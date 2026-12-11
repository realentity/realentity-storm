import { collections, createPrismaConnection, StormAcronymTakenError, type Collection, type PrismaConnection } from "@realentity/storm-db";

// M74-T6d1, one way in: the resolver of collections (data.save's lists, data.history's numbers) keeps every read and
// write within the owner's, whatever the filters say; a row by its id is never another user's. M74-T6d2: a collection is
// its identity (an acronym among the user's, a title): its rows and numbers are reached only through it.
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
  const record = (c: Collection, key: string, firstSeen = 0) =>
    db.client.dataRecord.create({
      data: { userId: c.userId, collectionId: c.collectionId, key, value: { key }, firstSeenAt: at(firstSeen), lastSeenAt: at(firstSeen) },
    });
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

    it("lists only the owner's, by acronym, each with how many rows it keeps", async () => {
      const jobs = await collection(mine, "jobs");
      await collection(mine, "prices");
      await record(jobs, "a");
      await record(jobs, "b");
      await record(await collection(theirs, "aaa"), "c");
      expect((await collections.list(db.client, mine)).map((c) => [c.acronym, c.userId, c.records])).toEqual([
        ["jobs", mine.userId, 2],
        ["prices", mine.userId, 0],
      ]);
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

  describe("records", () => {
    it("lists only the rows of the owner's collection, whatever the filters ask, in the order and shape asked", async () => {
      const jobs = await collection(mine, "jobs");
      const b = await record(jobs, "b", 2);
      const a = await record(jobs, "a", 1);
      await record(await collection(mine, "prices"), "a", 0);
      const theirJobs = await collection(theirs, "jobs");
      const other = await record(theirJobs, "a", 0);
      const ordered = await collections.records.list(db.client, mine, jobs.collectionId, { orderBy: { firstSeenAt: "asc" } });
      expect(ordered.map((r) => r.dataRecordId)).toEqual([a.dataRecordId, b.dataRecordId]);
      expect(await collections.records.list(db.client, mine, theirJobs.collectionId)).toEqual([]);
      expect(await collections.records.list(db.client, mine, jobs.collectionId, { where: { dataRecordId: other.dataRecordId } })).toEqual([]);
      expect(await collections.records.list(db.client, mine, jobs.collectionId, { where: { userId: theirs.userId } })).toEqual([]);
      const keys = await collections.records.list(db.client, mine, jobs.collectionId, { where: { key: { in: ["a", "z"] } }, select: { key: true } });
      expect(keys).toEqual([{ key: "a" }]);
    });

    it("saves a row by key in the owner's collection, never into another user's; in a batch transaction", async () => {
      const jobs = await collection(mine, "jobs");
      const theirJobs = await collection(theirs, "jobs");
      const other = await record(theirJobs, "a");
      const removed = await db.client.dataRecord.update({ where: { dataRecordId: (await record(jobs, "b", 0)).dataRecordId }, data: { removedAt: at(5) } });
      await db.client.$transaction([
        collections.records.save(db.client, mine, jobs.collectionId, "a", { title: "new" }, at(10)),
        collections.records.save(db.client, mine, jobs.collectionId, "b", { title: "back" }, at(10)),
      ]);
      const own = await db.client.dataRecord.findMany({ where: { collectionId: jobs.collectionId }, orderBy: { key: "asc" } });
      expect(own.map((r) => [r.userId, r.key, r.value, r.firstSeenAt.toISOString(), r.lastSeenAt.toISOString(), r.removedAt])).toEqual([
        [mine.userId, "a", { title: "new" }, at(10).toISOString(), at(10).toISOString(), null],
        [mine.userId, "b", { title: "back" }, removed.firstSeenAt.toISOString(), at(10).toISOString(), null],
      ]);
      await expect(collections.records.save(db.client, mine, theirJobs.collectionId, "a", { title: "mine" }, at(11))).rejects.toThrow();
      await expect(collections.records.save(db.client, mine, theirJobs.collectionId, "z", { title: "mine" }, at(11))).rejects.toThrow();
      expect(await db.client.dataRecord.findMany({ where: { collectionId: theirJobs.collectionId } })).toEqual([other]);
    });

    it("marks only rows of the owner's collection removed, by their ids; in a batch transaction", async () => {
      const jobs = await collection(mine, "jobs");
      const own = await record(jobs, "a");
      const kept = await record(jobs, "b");
      const elsewhere = await record(await collection(mine, "prices"), "a");
      const other = await record(await collection(theirs, "jobs"), "a");
      const ids = [own.dataRecordId, elsewhere.dataRecordId, other.dataRecordId];
      const [marked] = await db.client.$transaction([collections.records.markRemoved(db.client, mine, jobs.collectionId, ids, at(9))]);
      expect(marked.count).toBe(1);
      const removedAt = async (id: string) => (await db.client.dataRecord.findUniqueOrThrow({ where: { dataRecordId: id } })).removedAt;
      expect(await removedAt(own.dataRecordId)).toEqual(at(9));
      for (const row of [kept, elsewhere, other]) expect(await removedAt(row.dataRecordId)).toBeNull();
      expect((await collections.records.markRemoved(db.client, mine, other.collectionId, [other.dataRecordId], at(9))).count).toBe(0);
      expect(await removedAt(other.dataRecordId)).toBeNull();
      expect((await collections.records.markRemoved(db.client, mine, jobs.collectionId, [], at(9))).count).toBe(0);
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
