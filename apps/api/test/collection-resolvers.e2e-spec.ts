import { collections, createPrismaConnection, StormAcronymTakenError, type Collection, type PrismaConnection } from "@realentity/storm-db";

// M74-T6d1, one way in: the resolver of collections (data.history's numbers; M77-T4: data.save's lists are retired)
// keeps every read and write within the owner's, whatever the filters say; a number by its id is never another user's.
// M74-T6d2: a collection is its identity (an acronym among the user's, a title): its numbers are reached only through it.
describe("the resolver of collections: only the owner's (M74)", () => {
  let db: PrismaConnection;
  let mine: { userId: string };
  let theirs: { userId: string };

  beforeAll(async () => {
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    mine = { userId: (await db.client.user.create({ data: { email: `mine-${stamp}@storm.test` } })).userId };
    theirs = { userId: (await db.client.user.create({ data: { email: `theirs-${stamp}@storm.test` } })).userId };
  });

  afterEach(async () => {
    await db.client.user.deleteMany({ where: { userId: { in: [mine.userId, theirs.userId] } } });
  });

  afterAll(async () => {
    await db.close();
  });

  const at = (minutes: number) => new Date(Date.UTC(2027, 0, 1, 0, minutes));
  const collection = (owner: { userId: string }, acronym: string): Promise<Collection> =>
    db.client.collection.create({ data: { userId: owner.userId, acronym, title: acronym } });
  const point = (c: Collection, key: string, value: number, minute: number) =>
    db.client.dataPoint.create({ data: { userId: c.userId, collectionId: c.collectionId, key, value, at: at(minute) } });

  describe("collections", () => {
    it("gets only the owner's by id, and by acronym only among the user's", async () => {
      const own = await collection(mine, "jobs");
      const other = await collection(theirs, "prices");
      expect((await collections.tryGet(db.client, mine, own.collectionId))?.collectionId).toBe(own.collectionId);
      expect(await collections.tryGet(db.client, mine, other.collectionId)).toBeNull();
      expect((await collections.byAcronym(db.client, mine, "jobs"))?.collectionId).toBe(own.collectionId);
      expect(await collections.byAcronym(db.client, mine, "prices")).toBeNull();
      expect(await collections.byAcronyms(db.client, mine, ["jobs", "prices", "none"])).toEqual([{ collectionId: own.collectionId, acronym: "jobs" }]);
    });

    it("makes the user's of an acronym once, titled from it; another user's of that acronym is another one", async () => {
      const other = await collection(theirs, "listing_prices");
      const made = await collections.make(db.client, mine, "listing_prices");
      expect([made.userId, made.acronym, made.title]).toEqual([mine.userId, "listing_prices", "Listing prices"]);
      expect(made.collectionId).not.toBe(other.collectionId);
      expect((await collections.make(db.client, mine, "listing_prices")).collectionId).toBe(made.collectionId);
      await expect(collections.make(db.client, mine, "listing-prices")).rejects.toThrow(StormAcronymTakenError);
      expect(await db.client.collection.count({ where: { userId: mine.userId } })).toBe(1);
      expect(await db.client.collection.findUniqueOrThrow({ where: { collectionId: other.collectionId } })).toEqual(other);
    });
  });

  describe("points", () => {
    it("lists only the numbers of the owner's collection, whatever the filters ask, in the order and shape asked", async () => {
      const prices = await collection(mine, "prices");
      await point(prices, "a", 2, 2);
      await point(prices, "a", 1, 1);
      await point(prices, "b", 5, 0);
      await point(await collection(mine, "other"), "a", 9, 0);
      const theirPrices = await collection(theirs, "prices");
      const other = await point(theirPrices, "a", 7, 0);
      const series = await collections.points.list(db.client, mine, prices.collectionId, { where: { key: "a" }, orderBy: { at: "asc" }, select: { at: true, value: true } });
      expect(series).toEqual([
        { at: at(1), value: 1 },
        { at: at(2), value: 2 },
      ]);
      const all = await collections.points.list(db.client, mine, prices.collectionId, { orderBy: { at: "asc" } });
      expect(all.map((p) => [p.key, p.value])).toEqual([["b", 5], ["a", 1], ["a", 2]]);
      expect(await collections.points.list(db.client, mine, theirPrices.collectionId)).toEqual([]);
      expect(await collections.points.list(db.client, mine, prices.collectionId, { where: { dataPointId: other.dataPointId } })).toEqual([]);
      expect(await collections.points.list(db.client, mine, prices.collectionId, { where: { userId: theirs.userId } })).toEqual([]);
    });

    it("adds numbers to the owner's collection: only their key, value and time, never another id, owner or collection", async () => {
      const prices = await collection(mine, "prices");
      const elsewhere = await collection(mine, "other");
      const theirPrices = await collection(theirs, "prices");
      const other = await point(theirPrices, "a", 7, 0);
      const added = await collections.points.add(db.client, mine, prices.collectionId, [
        { key: "a", value: 1, at: at(1), userId: theirs.userId, dataPointId: other.dataPointId, collectionId: elsewhere.collectionId } as never,
        { key: "b", value: 2, at: at(1) },
      ]);
      expect(added).toBe(2);
      const own = await db.client.dataPoint.findMany({ where: { userId: mine.userId }, orderBy: { key: "asc" } });
      expect(own.map((p) => [p.collectionId, p.key, p.value, p.at])).toEqual([
        [prices.collectionId, "a", 1, at(1)],
        [prices.collectionId, "b", 2, at(1)],
      ]);
      expect(own.map((p) => p.dataPointId)).not.toContain(other.dataPointId);
      await expect(collections.points.add(db.client, mine, theirPrices.collectionId, [{ key: "b", value: 3, at: at(2) }])).rejects.toThrow();
      expect(await db.client.dataPoint.findMany({ where: { collectionId: theirPrices.collectionId } })).toEqual([other]);
    });

    it("keeps the latest numbers of a key in the owner's collection, never removing another collection's or user's", async () => {
      const prices = await collection(mine, "prices");
      const elsewhere = await collection(mine, "other");
      const theirPrices = await collection(theirs, "prices");
      for (let minute = 1; minute <= 4; minute++) await point(prices, "a", minute, minute);
      await point(prices, "b", 9, 0);
      await point(elsewhere, "a", 9, 0);
      for (let minute = 0; minute <= 5; minute++) await point(theirPrices, "a", minute, minute);
      expect(await collections.points.keepLatest(db.client, mine, prices.collectionId, "a", 2)).toBe(2);
      const own = await db.client.dataPoint.findMany({ where: { userId: mine.userId }, orderBy: [{ collection: { acronym: "asc" } }, { key: "asc" }, { at: "asc" }] });
      expect(own.map((p) => [p.collectionId, p.key, p.value])).toEqual([
        [elsewhere.collectionId, "a", 9],
        [prices.collectionId, "a", 3],
        [prices.collectionId, "a", 4],
        [prices.collectionId, "b", 9],
      ]);
      expect(await collections.points.keepLatest(db.client, mine, theirPrices.collectionId, "a", 2)).toBe(0);
      expect(await db.client.dataPoint.count({ where: { userId: theirs.userId } })).toBe(6);
      expect(await collections.points.keepLatest(db.client, mine, prices.collectionId, "a", 2)).toBe(0);
    });
  });
});
