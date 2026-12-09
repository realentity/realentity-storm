import { collections, createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";

// M74-T6d1, one way in: the resolver of collections (data.save's lists, data.history's numbers) keeps every read and
// write within the owner's, whatever the filters say; a row by its id is never another user's.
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
  const record = (owner: { userId: string }, collection: string, key: string, firstSeen = 0) =>
    db.client.dataRecord.create({
      data: { userId: owner.userId, collection, key, value: { key }, firstSeenAt: at(firstSeen), lastSeenAt: at(firstSeen) },
    });
  const point = (owner: { userId: string }, collection: string, key: string, value: number, minute: number) =>
    db.client.dataPoint.create({ data: { userId: owner.userId, collection, key, value, at: at(minute) } });

  describe("records", () => {
    it("lists only the owner's rows, whatever the filters ask, in the order and shape asked", async () => {
      const b = await record(mine, "jobs", "b", 2);
      const a = await record(mine, "jobs", "a", 1);
      await record(mine, "prices", "a", 0);
      const other = await record(theirs, "jobs", "a", 0);
      const ordered = await collections.records.list(db.client, mine, { where: { collection: "jobs" }, orderBy: { firstSeenAt: "asc" } });
      expect(ordered.map((r) => r.dataRecordId)).toEqual([a.dataRecordId, b.dataRecordId]);
      expect(await collections.records.list(db.client, mine, { where: { dataRecordId: other.dataRecordId } })).toEqual([]);
      expect(await collections.records.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
      const keys = await collections.records.list(db.client, mine, { where: { collection: "jobs", key: { in: ["a", "z"] } }, select: { key: true } });
      expect(keys).toEqual([{ key: "a" }]);
    });

    it("counts only the owner's rows per collection, by name", async () => {
      await record(mine, "prices", "a");
      await record(mine, "jobs", "a");
      await record(mine, "jobs", "b");
      await record(theirs, "jobs", "c");
      await record(theirs, "other", "a");
      expect(await collections.records.counts(db.client, mine)).toEqual([
        { collection: "jobs", count: 2 },
        { collection: "prices", count: 1 },
      ]);
    });

    it("saves the owner's row by collection and key, never over another user's; in a batch transaction", async () => {
      const other = await record(theirs, "jobs", "a");
      const removed = await db.client.dataRecord.update({
        where: { dataRecordId: (await record(mine, "jobs", "b", 0)).dataRecordId },
        data: { removedAt: at(5) },
      });
      await db.client.$transaction([
        collections.records.save(db.client, mine, { collection: "jobs", key: "a" }, { title: "new" }, at(10)),
        collections.records.save(db.client, mine, { collection: "jobs", key: "b" }, { title: "back" }, at(10)),
      ]);
      const rows = await db.client.dataRecord.findMany({ where: { collection: "jobs" }, orderBy: [{ userId: "asc" }, { key: "asc" }] });
      const own = rows.filter((r) => r.userId === mine.userId);
      expect(own.map((r) => [r.key, r.value, r.firstSeenAt.toISOString(), r.lastSeenAt.toISOString(), r.removedAt])).toEqual([
        ["a", { title: "new" }, at(10).toISOString(), at(10).toISOString(), null],
        ["b", { title: "back" }, removed.firstSeenAt.toISOString(), at(10).toISOString(), null],
      ]);
      expect(await db.client.dataRecord.findUniqueOrThrow({ where: { dataRecordId: other.dataRecordId } })).toEqual(other);
    });

    it("marks only the owner's rows removed, by their ids; in a batch transaction", async () => {
      const own = await record(mine, "jobs", "a");
      const kept = await record(mine, "jobs", "b");
      const other = await record(theirs, "jobs", "a");
      const [marked] = await db.client.$transaction([collections.records.markRemoved(db.client, mine, [own.dataRecordId, other.dataRecordId], at(9))]);
      expect(marked.count).toBe(1);
      expect((await db.client.dataRecord.findUniqueOrThrow({ where: { dataRecordId: own.dataRecordId } })).removedAt).toEqual(at(9));
      expect((await db.client.dataRecord.findUniqueOrThrow({ where: { dataRecordId: kept.dataRecordId } })).removedAt).toBeNull();
      expect((await db.client.dataRecord.findUniqueOrThrow({ where: { dataRecordId: other.dataRecordId } })).removedAt).toBeNull();
      expect((await collections.records.markRemoved(db.client, mine, [], at(9))).count).toBe(0);
    });
  });

  describe("points", () => {
    it("lists only the owner's numbers, whatever the filters ask, in the order and shape asked", async () => {
      await point(mine, "prices", "a", 2, 2);
      await point(mine, "prices", "a", 1, 1);
      await point(mine, "prices", "b", 5, 0);
      await point(mine, "other", "a", 9, 0);
      const other = await point(theirs, "prices", "a", 7, 0);
      const series = await collections.points.list(db.client, mine, {
        where: { collection: "prices", key: "a" },
        orderBy: { at: "asc" },
        select: { at: true, value: true },
      });
      expect(series).toEqual([
        { at: at(1), value: 1 },
        { at: at(2), value: 2 },
      ]);
      const all = await collections.points.list(db.client, mine, { where: { collection: "prices", key: { in: ["a", "b"] } }, orderBy: { at: "asc" } });
      expect(all.map((p) => [p.key, p.value])).toEqual([["b", 5], ["a", 1], ["a", 2]]);
      expect(await collections.points.list(db.client, mine, { where: { dataPointId: other.dataPointId } })).toEqual([]);
      expect(await collections.points.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
    });

    it("adds the owner's numbers: only their key, value and time, never another id or owner", async () => {
      const other = await point(theirs, "prices", "a", 7, 0);
      const added = await collections.points.add(db.client, mine, "prices", [
        { key: "a", value: 1, at: at(1), userId: theirs.userId, dataPointId: other.dataPointId, collection: "other" } as never,
        { key: "b", value: 2, at: at(1) },
      ]);
      expect(added.count).toBe(2);
      const own = await db.client.dataPoint.findMany({ where: { userId: mine.userId }, orderBy: { key: "asc" } });
      expect(own.map((p) => [p.collection, p.key, p.value, p.at])).toEqual([
        ["prices", "a", 1, at(1)],
        ["prices", "b", 2, at(1)],
      ]);
      expect(own.map((p) => p.dataPointId)).not.toContain(other.dataPointId);
      expect(await db.client.dataPoint.count({ where: { userId: theirs.userId } })).toBe(1);
    });

    it("keeps the owner's latest numbers of a key, never removing another user's", async () => {
      for (let minute = 1; minute <= 4; minute++) await point(mine, "prices", "a", minute, minute);
      await point(mine, "prices", "b", 9, 0);
      await point(mine, "other", "a", 9, 0);
      for (let minute = 0; minute <= 5; minute++) await point(theirs, "prices", "a", minute, minute);
      expect(await collections.points.keepLatest(db.client, mine, "prices", "a", 2)).toBe(2);
      const own = await db.client.dataPoint.findMany({ where: { userId: mine.userId }, orderBy: [{ collection: "asc" }, { key: "asc" }, { at: "asc" }] });
      expect(own.map((p) => [p.collection, p.key, p.value])).toEqual([
        ["other", "a", 9],
        ["prices", "a", 3],
        ["prices", "a", 4],
        ["prices", "b", 9],
      ]);
      expect(await db.client.dataPoint.count({ where: { userId: theirs.userId } })).toBe(6);
      expect(await collections.points.keepLatest(db.client, mine, "prices", "a", 2)).toBe(0);
    });
  });
});
