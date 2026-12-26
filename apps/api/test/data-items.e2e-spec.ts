import {
  ANY_OWNER,
  appFiles,
  appTypes,
  appUses,
  createPrismaConnection,
  dataItems,
  StormNotFoundError,
  type PrismaConnection,
} from "@realentity/storm-db";
import { randomUUID } from "node:crypto";
import { createTestApp, type TestApp } from "./support/test-app";
import { fieldIdOf, placeOf, stateIdOf, typeIdOf } from "./support/type-ids";

// M74-T5a: one way in for saved data: data items, an App's files and its uses chosen, only through their resolvers,
// each call about one owner's
describe("the resolvers of data items, files and uses (M74-T5a)", () => {
  let api: TestApp;
  let db: PrismaConnection;
  let mine: { userId: string };
  let theirs: { userId: string };
  let [appId, otherAppId, theirAppId] = ["", "", ""];
  // M74-T5b1: the resolvers take ids: the types' (mine, the other App's, theirs) and the fields' (a file's place).
  let t: Record<"book" | "author" | "film" | "otherBook" | "otherFilm" | "otherMovie" | "otherActor" | "theirBook", string>;
  let f: Record<"scan" | "cover" | "otherScan" | "theirScan", { typeId: string; fieldId: string }>;

  const stored = () => {
    const appFileId = randomUUID();
    return { appFileId, filename: "scan.pdf", mime: "application/pdf", size: 3, sha256: "a".repeat(64), path: `app-files/${appFileId}.pdf`, thumbPath: null };
  };

  beforeAll(async () => {
    api = await createTestApp();
    await api.signedIn();
    db = createPrismaConnection();
    mine = { userId: (await db.client.user.findFirstOrThrow({ orderBy: { dateCreated: "asc" } })).userId };
    theirs = { userId: (await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } })).userId };
  });

  beforeEach(async () => {
    const app = (owner: { userId: string }, name: string) => db.client.app.create({ data: { userId: owner.userId, name, acronym: `${name}_${Date.now()}` } });
    [appId, otherAppId, theirAppId] = [(await app(mine, "books")).appId, (await app(mine, "films")).appId, (await app(theirs, "books")).appId];
    // M74-T5b1: their types and fields, as their saves would have kept them.
    for (const id of [appId, otherAppId, theirAppId]) {
      for (const [type, field] of [["book", "scan"], ["book", "cover"], ["author", "name"], ["film", "title"], ["movie", "title"], ["actor", "name"]])
        await fieldIdOf(db.client, id, type, field);
      // M74-T5b2: a book's states, as its stages would have kept them.
      for (const state of ["unread", "read"]) await stateIdOf(db.client, id, "book", state);
    }
    const type = (id: string, name: string) => typeIdOf(db.client, id, name);
    t = {
      book: await type(appId, "book"),
      author: await type(appId, "author"),
      film: await type(appId, "film"),
      otherBook: await type(otherAppId, "book"),
      otherFilm: await type(otherAppId, "film"),
      otherMovie: await type(otherAppId, "movie"),
      otherActor: await type(otherAppId, "actor"),
      theirBook: await type(theirAppId, "book"),
    };
    f = {
      scan: await placeOf(db.client, appId, "book", "scan"),
      cover: await placeOf(db.client, appId, "book", "cover"),
      otherScan: await placeOf(db.client, otherAppId, "book", "scan"),
      theirScan: await placeOf(db.client, theirAppId, "book", "scan"),
    };
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.client.user.delete({ where: { userId: theirs.userId } });
    await db.close();
    await api.close();
  });

  const scope = (typeId?: string) => ({ typeId: typeId ?? t.book });
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 9, minutes));

  it("reads only the owner's: another user's data items, files and uses are none", async () => {
    await dataItems.create(db.client, theirs, scope(t.theirBook), { key: "b1", value: { isbn: "b1" } });
    await appFiles.record(db.client, theirs, { ...f.theirScan, key: "b1" }, stored());
    await appUses.set(db.client, theirs, { appId: theirAppId, name: "author" }, { typeId: t.theirBook });

    expect(await dataItems.list(db.client, mine, scope(t.theirBook))).toEqual([]);
    expect(await dataItems.count(db.client, mine, scope(t.theirBook))).toBe(0);
    expect(await dataItems.keys(db.client, mine, scope(t.theirBook))).toEqual([]);
    expect(await dataItems.tryGet(db.client, mine, { ...scope(t.theirBook), key: "b1" })).toBeNull();
    expect(await dataItems.latest(db.client, mine, scope(t.theirBook))).toBeNull();
    expect(await dataItems.counts(db.client, mine, [theirAppId])).toEqual([]);
    expect(await dataItems.inIdOrder(db.client, mine)).toEqual([]);
    expect(await appFiles.ofApp(db.client, mine, theirAppId)).toEqual([]);
    expect(await appFiles.ofType(db.client, mine, scope(t.theirBook))).toEqual([]);
    expect(await appUses.ofApps(db.client, mine, [theirAppId])).toEqual([]);
    expect(await appUses.tryGet(db.client, mine, { appId: theirAppId, name: "author" })).toBeNull();
    expect(await appUses.readersOf(db.client, mine, theirAppId)).toEqual([]);
    // Their own, and anyone's for what Storm itself does.
    expect(await dataItems.count(db.client, theirs, scope(t.theirBook))).toBe(1);
    expect((await dataItems.inIdOrder(db.client, ANY_OWNER)).map((i) => i.key)).toEqual(["b1"]);
  });

  it("writes only into the owner's Apps: another user's data items, files and uses aren't changed", async () => {
    const item = await dataItems.create(db.client, theirs, scope(t.theirBook), { key: "b1", value: { isbn: "b1" } });
    const file = await appFiles.record(db.client, theirs, { ...f.theirScan, key: null }, stored());
    await appUses.set(db.client, theirs, { appId: theirAppId, name: "author" }, { typeId: t.theirBook });

    await expect(dataItems.create(db.client, mine, scope(t.theirBook), { key: "b2" })).rejects.toBeInstanceOf(StormNotFoundError);
    await expect(dataItems.createMany(db.client, mine, scope(t.theirBook), [{ key: "b2" }])).rejects.toBeInstanceOf(StormNotFoundError);
    await expect(dataItems.save(db.client, mine, scope(t.theirBook), [{ key: "b1", value: { isbn: "x" }, stage: null, stageDates: {} }], at(0))).rejects.toBeInstanceOf(StormNotFoundError);
    await expect(dataItems.update(db.client, mine, item.id, { value: { isbn: "x" } })).rejects.toThrow();
    await expect(dataItems.delete(db.client, mine, item.id)).rejects.toThrow();
    expect(await dataItems.updateIf(db.client, mine, item.id, item, { value: { isbn: "x" } })).toBe(false);
    await dataItems.markRemoved(db.client, mine, [item.id], at(0));
    expect(await dataItems.deleteAll(db.client, mine, scope(t.theirBook))).toBe(0);
    await expect(appFiles.record(db.client, mine, { ...f.theirScan, key: null }, stored())).rejects.toBeInstanceOf(StormNotFoundError);
    expect(await appFiles.claim(db.client, mine, file.appFileId, "b1")).toBe(false);
    await appFiles.drop(db.client, mine, [file.appFileId]);
    expect(await appFiles.sweep(db.client, mine, theirAppId, at(59 + 60 * 24 * 400))).toEqual([]);
    await expect(appUses.set(db.client, mine, { appId: theirAppId, name: "author" }, { typeId: t.book })).rejects.toBeInstanceOf(StormNotFoundError);
    // Nor reads another user's type.
    await expect(appUses.set(db.client, mine, { appId, name: "book" }, { typeId: t.theirBook })).rejects.toBeInstanceOf(StormNotFoundError);
    await expect(appUses.add(db.client, mine, { appId, name: "book" }, { typeId: t.theirBook })).rejects.toBeInstanceOf(StormNotFoundError);
    expect(await appUses.ofApps(db.client, mine, [appId])).toEqual([]);
    await expect(appUses.add(db.client, mine, { appId: theirAppId, name: "editor" }, { typeId: t.book })).rejects.toBeInstanceOf(StormNotFoundError);
    await appUses.clear(db.client, mine, { appId: theirAppId, name: "author" });
    // M74-T5b1: nor by ids that are none of theirs: a type that isn't there, a field of another type (mine), a use of a
    // type that isn't there; nor are another user's App's ids given.
    await expect(dataItems.create(db.client, theirs, { typeId: randomUUID() }, { key: "b3" })).rejects.toBeInstanceOf(StormNotFoundError);
    await expect(appFiles.record(db.client, theirs, { typeId: t.theirBook, fieldId: f.scan.fieldId, key: null }, stored())).rejects.toBeInstanceOf(StormNotFoundError);
    await expect(appUses.set(db.client, theirs, { appId: theirAppId, name: "author" }, { typeId: randomUUID() })).rejects.toBeInstanceOf(StormNotFoundError);
    await expect(appTypes.ids(db.client, mine, { kind: "app", id: theirAppId })).rejects.toThrow();
    await appUses.drop(db.client, mine, (await appUses.ofApps(db.client, theirs, [theirAppId])).map((u) => u.appUseId));

    expect(await dataItems.list(db.client, theirs, scope(t.theirBook))).toEqual([expect.objectContaining({ key: "b1", value: { isbn: "b1" }, removedAt: null })]);
    expect(await appFiles.tryGet(db.client, theirs, file.appFileId)).toMatchObject({ key: null });
    expect(await appUses.tryGet(db.client, theirs, { appId: theirAppId, name: "author" })).toMatchObject({ sourceType: "book" });
  });

  it("lists a type's data items there, removed or either, by keys, newest first or by key, a page of them", async () => {
    await dataItems.createMany(db.client, mine, scope(), [
      { key: "c", value: { isbn: "c" }, firstSeenAt: at(1), lastSeenAt: at(5) },
      { key: "a", value: { isbn: "a" }, firstSeenAt: at(2), lastSeenAt: at(7), removedAt: at(8) },
      { key: "b", value: { isbn: "b" }, firstSeenAt: at(3), lastSeenAt: at(3) },
    ]);
    await dataItems.create(db.client, mine, scope(t.author), { key: "x" });
    await dataItems.create(db.client, mine, scope(t.otherBook), { key: "a" });
    const keys = async (filter: Parameters<typeof dataItems.list>[3]) => (await dataItems.list(db.client, mine, scope(), filter)).map((i) => i.key);
    // Each with its type: its id and its acronym.
    expect((await dataItems.list(db.client, mine, scope())).map((i) => [i.appId, i.typeId, i.type])).toEqual([[appId, t.book, "book"], [appId, t.book, "book"], [appId, t.book, "book"]]);

    expect(await keys({ order: "firstSeen" })).toEqual(["b", "a", "c"]);
    expect(await keys({ order: "lastSeen" })).toEqual(["a", "c", "b"]);
    expect(await keys({ order: "key" })).toEqual(["a", "b", "c"]);
    expect(await keys({ order: "key", removed: false })).toEqual(["b", "c"]);
    expect(await keys({ order: "key", removed: true })).toEqual(["a"]);
    expect(await keys({ order: "key", removed: "any" })).toEqual(["a", "b", "c"]);
    expect(await keys({ order: "key", keys: ["a", "c", "z"] })).toEqual(["a", "c"]);
    expect(await keys({ order: "key", keys: [] })).toEqual([]);
    expect(await keys({ order: "key", skip: 1, take: 1 })).toEqual(["b"]);
    // Seen at once (one save): by key, whatever order they were written in.
    const seenAtOnce = [{ key: "z", firstSeenAt: at(9), lastSeenAt: at(9) }, { key: "y", firstSeenAt: at(9), lastSeenAt: at(9) }];
    await dataItems.createMany(db.client, mine, scope(t.author), seenAtOnce);
    for (const order of ["firstSeen", "lastSeen"] as const)
      expect((await dataItems.list(db.client, mine, scope(t.author), { order })).map((i) => i.key)).toEqual(["x", "y", "z"]);
    expect([await dataItems.count(db.client, mine, scope()), await dataItems.count(db.client, mine, scope(), { removed: false })]).toEqual([3, 2]);
    expect((await dataItems.keys(db.client, mine, scope(), { keys: ["a", "z"] })).sort()).toEqual(["a"]);
    // The latest not removed: "a" was seen last, but is removed.
    expect((await dataItems.latest(db.client, mine, scope()))?.key).toBe("c");
    expect(await dataItems.counts(db.client, mine, [appId, otherAppId], { removed: false })).toEqual(
      expect.arrayContaining([
        { appId, typeId: t.book, type: "book", count: 2 },
        { appId, typeId: t.author, type: "author", count: 3 },
        { appId: otherAppId, typeId: t.otherBook, type: "book", count: 1 },
      ]),
    );
    // In batches by key, all of them.
    const batches: string[][] = [];
    for await (const batch of dataItems.batches(db.client, mine, scope())) batches.push(batch.map((i) => i.key));
    expect(batches.flat()).toEqual(["a", "b", "c"]);
  });

  it("writes by its id or its key in its type: another App's of the same key, or another type's, isn't touched", async () => {
    const [a, other, author] = [
      await dataItems.create(db.client, mine, scope(), { key: "a", value: { isbn: "a" }, stage: "unread", stageDates: { unread: "2026-12-01T00:00:00.000Z" } }),
      await dataItems.create(db.client, mine, scope(t.otherBook), { key: "a", value: { isbn: "a" } }),
      await dataItems.create(db.client, mine, scope(t.author), { key: "a", value: { name: "a" } }),
    ];
    await dataItems.update(db.client, mine, a.id, { mine: { note: "kept" }, stage: "read", stageDates: { read: "2026-12-02T00:00:00.000Z" } });
    expect(await dataItems.tryGet(db.client, mine, { ...scope(), key: "a" })).toMatchObject({ value: { isbn: "a" }, mine: { note: "kept" }, stage: "read" });

    // data.save: the user's values and when it was first seen stay; one removed is there again.
    await dataItems.markRemoved(db.client, mine, [a.id], at(9));
    await dataItems.save(db.client, mine, scope(), [
      { key: "a", value: { isbn: "a", title: "A" }, stage: "read", stageDates: {} },
      { key: "n", value: { isbn: "n" }, stage: null, stageDates: {} },
    ], at(10));
    const saved = await dataItems.tryGet(db.client, mine, { ...scope(), key: "a" });
    expect(saved).toMatchObject({ value: { isbn: "a", title: "A" }, mine: { note: "kept" }, removedAt: null, lastSeenAt: at(10), firstSeenAt: a.firstSeenAt });
    expect(await dataItems.tryGet(db.client, mine, { ...scope(), key: "n" })).toMatchObject({ firstSeenAt: at(10), lastSeenAt: at(10) });

    // Only if unchanged since it was read.
    expect(await dataItems.updateIf(db.client, mine, a.id, { value: { isbn: "old" }, mine: { note: "kept" } }, { value: { isbn: "x" } })).toBe(false);
    expect(await dataItems.updateIf(db.client, mine, a.id, saved!, { value: { isbn: "x" } })).toBe(true);

    await dataItems.delete(db.client, mine, a.id);
    expect(await dataItems.deleteAll(db.client, mine, scope())).toBe(1);
    expect((await dataItems.tryGet(db.client, mine, { ...scope(t.otherBook), key: "a" }))?.id).toBe(other.id);
    expect((await dataItems.tryGet(db.client, mine, { typeId: t.author, key: "a" }))?.id).toBe(author.id);
  });

  it("files: a data item's, a type's, an App's; claimed once, swept only when no one's", async () => {
    const [upload, kept, there] = [stored(), stored(), stored()];
    const recorded = await appFiles.record(db.client, mine, { ...f.scan, key: null }, upload);
    await appFiles.record(db.client, mine, { ...f.scan, key: "a" }, kept);
    await appFiles.record(db.client, mine, { ...f.otherScan, key: "a" }, there);

    expect(await appFiles.tryGetIn(db.client, mine, recorded.appFileId, { fieldId: f.cover.fieldId })).toBeNull();
    expect(await appFiles.tryGetAttached(db.client, mine, recorded.appFileId, appId)).toBeNull();
    expect(await appFiles.claim(db.client, mine, recorded.appFileId, "b")).toBe(true);
    expect(await appFiles.claim(db.client, mine, recorded.appFileId, "c")).toBe(false);
    expect(await appFiles.tryGetAttached(db.client, mine, recorded.appFileId, appId)).toMatchObject({ key: "b" });
    expect((await appFiles.ofItem(db.client, mine, { ...scope(), key: "a" })).map((f) => f.appFileId)).toEqual([kept.appFileId]);
    expect((await appFiles.ofItems(db.client, mine, scope(), ["a", "b"])).map((f) => f.appFileId).sort()).toEqual([upload.appFileId, kept.appFileId].sort());
    expect(await appFiles.countOfType(db.client, mine, scope())).toBe(2);
    expect((await appFiles.ofApp(db.client, mine, appId)).length).toBe(2);

    const old = await appFiles.record(db.client, mine, { ...f.scan, key: null }, stored());
    expect(await appFiles.sweep(db.client, mine, appId, new Date(Date.now() - 60_000))).toEqual([]);
    expect(await appFiles.sweep(db.client, mine, appId, new Date(Date.now() + 60_000))).toEqual([{ path: old.path, thumbPath: null }]);
    await appFiles.drop(db.client, mine, [kept.appFileId]);
    expect(await appFiles.countOfType(db.client, mine, scope())).toBe(1);
    expect(await appFiles.countOfType(db.client, mine, scope(t.otherBook))).toBe(1);
  });

  it("uses: set, filled again, added, cleared and dropped within the owner's Apps; what reads an App", async () => {
    await appUses.set(db.client, mine, { appId, name: "film" }, { typeId: t.otherFilm });
    await appUses.set(db.client, mine, { appId, name: "film" }, { typeId: t.otherMovie });
    await appUses.add(db.client, mine, { appId, name: "actor" }, { typeId: t.otherActor });
    expect((await appUses.ofApps(db.client, mine, [appId])).map((u) => [u.name, u.sourceType]).sort()).toEqual([["actor", "actor"], ["film", "movie"]]);
    expect((await appUses.readersOf(db.client, mine, otherAppId)).map((u) => u.name)).toEqual(["actor", "film"]);
    await appUses.clear(db.client, mine, { appId, name: "film" });
    const [actor] = await appUses.ofApps(db.client, mine, [appId]);
    await appUses.drop(db.client, mine, [actor.appUseId]);
    expect(await appUses.ofApps(db.client, mine, [appId])).toEqual([]);
  });

  // M74-T5b1: a type is its id: another App's of the same acronym, or another type's field of the same acronym and its
  // data item of the same key, is never taken for it.
  // Stored by the states' ids, whose order is the database's: read in the order they were reached, at once by state.
  it("gives the stage dates in the order they were reached", async () => {
    const states = ["wanted", "ordered", "owned", "lent", "back", "given"];
    for (const state of states) await stateIdOf(db.client, appId, "book", state);
    const reached = { given: "2026-12-06T00:00:00.000Z", back: "2026-12-03T00:00:00.000Z", ordered: "2026-12-02T00:00:00.000Z", wanted: "2026-12-01T00:00:00.000Z", owned: "2026-12-03T00:00:00.000Z", lent: "2026-12-03T00:00:00.000Z" };
    await dataItems.create(db.client, mine, scope(), { key: "a", stage: "given", stageDates: reached });
    const read = await dataItems.tryGet(db.client, mine, { ...scope(), key: "a" });
    expect(Object.keys(read!.stageDates)).toEqual(["wanted", "ordered", "back", "lent", "owned", "given"]);
    expect(read!.stageDates).toEqual(reached);
  });

  it("never takes one type for another: the same acronym in another App, the same field and key in another type", async () => {
    await fieldIdOf(db.client, appId, "author", "scan");
    // The ids an App's parts have, taken once by what reads or writes its data: each App's own.
    const [mineIds, otherIds] = [await appTypes.ids(db.client, mine, { kind: "app", id: appId }), await appTypes.ids(db.client, mine, { kind: "app", id: otherAppId })];
    expect([mineIds.appId, mineIds.type("book"), otherIds.type("book")]).toEqual([appId, t.book, t.otherBook]);
    expect(t.book).not.toBe(t.otherBook);
    expect(mineIds.field("book", "scan")).toEqual(f.scan);
    expect(mineIds.tryField("author", "scan")?.fieldId).not.toBe(f.scan.fieldId);
    expect([mineIds.tryType("nope"), mineIds.tryField("book", "nope"), mineIds.tryField("nope", "scan")]).toEqual([null, null, null]);
    expect(() => mineIds.type("nope")).toThrow(StormNotFoundError);
    expect(() => mineIds.field("book", "nope")).toThrow(StormNotFoundError);
    const [bookA, authorA, otherA] = [
      await dataItems.create(db.client, mine, scope(), { key: "a" }),
      await dataItems.create(db.client, mine, scope(t.author), { key: "a" }),
      await dataItems.create(db.client, mine, scope(t.otherBook), { key: "a" }),
    ];
    const [bookScan, authorScan, otherScan] = [stored(), stored(), stored()];
    await appFiles.record(db.client, mine, { ...f.scan, key: "a" }, bookScan);
    await appFiles.record(db.client, mine, { ...(await placeOf(db.client, appId, "author", "scan")), key: "a" }, authorScan);
    await appFiles.record(db.client, mine, { ...f.otherScan, key: "a" }, otherScan);

    // Data items.
    expect((await dataItems.list(db.client, mine, scope())).map((i) => i.id)).toEqual([bookA.id]);
    expect((await dataItems.tryGet(db.client, mine, { ...scope(t.otherBook), key: "a" }))?.id).toBe(otherA.id);
    expect(await dataItems.tryGet(db.client, mine, { typeId: t.film, key: "a" })).toBeNull();
    // Its files: read with their type's and field's acronyms.
    expect(await appFiles.tryGet(db.client, mine, authorScan.appFileId)).toMatchObject({ ...(await placeOf(db.client, appId, "author", "scan")), key: "a" });
    expect(await appFiles.tryGetIn(db.client, mine, authorScan.appFileId, { fieldId: f.scan.fieldId })).toBeNull();
    expect(await appFiles.tryGetIn(db.client, mine, otherScan.appFileId, { fieldId: f.scan.fieldId })).toBeNull();
    expect((await appFiles.tryGetIn(db.client, mine, bookScan.appFileId, { fieldId: f.scan.fieldId }))?.appFileId).toBe(bookScan.appFileId);
    expect((await appFiles.ofItem(db.client, mine, { ...scope(), key: "a" })).map((f) => f.appFileId)).toEqual([bookScan.appFileId]);
    expect((await appFiles.ofItems(db.client, mine, scope(), ["a"])).map((f) => f.appFileId)).toEqual([bookScan.appFileId]);
    expect((await appFiles.ofType(db.client, mine, scope(t.otherBook))).map((f) => f.appFileId)).toEqual([otherScan.appFileId]);
    // A field of another type (book's cover, given as author's): none.
    await expect(appFiles.record(db.client, mine, { typeId: t.author, fieldId: f.cover.fieldId, key: null }, stored())).rejects.toBeInstanceOf(StormNotFoundError);

    // Locked: only the type's data items of these keys; another type's of the same key can still be locked meanwhile.
    const other = createPrismaConnection();
    const free = async (id: string) =>
      other.client.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "DataEntities" WHERE "dataEntityId" = ${id}::uuid FOR UPDATE NOWAIT`;
      }).then(
        () => true,
        () => false,
      );
    try {
      await db.client.$transaction(async (tx) => {
        await dataItems.lock(tx, mine, [t.book], ["a"]);
        expect([await free(bookA.id), await free(authorA.id), await free(otherA.id)]).toEqual([false, true, true]);
      });
      await db.client.$transaction(async (tx) => {
        await dataItems.lock(tx, mine, [t.author]);
        expect([await free(bookA.id), await free(authorA.id)]).toEqual([true, false]);
      });
    } finally {
      await other.close();
    }
  });
});
