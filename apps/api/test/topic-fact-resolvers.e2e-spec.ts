import { ANY_OWNER, createPrismaConnection, topics, type PrismaConnection } from "@realentity/storm-db";

// M74-T9e, one way in: the topics' facts and their sources' passages go through the resolver of topics, within the
// owner's: facts listed, counted and got by their id, written by their id (never their id or owner), made again under
// their id by an undo; passages listed, counted, removed with their source and moved with it. Another user's are never
// read or changed; the caller's filters, order and page are kept; the writes go in the caller's transaction.
describe("the resolver of topics: facts and passages, only the owner's (M74)", () => {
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

  const topic = async (owner: { userId: string }, name: string) => (await topics.create(db.client, owner, { name })).topicId;
  const source = (owner: { userId: string }, topicId: string, location: string) =>
    topics.sources.create(db.client, owner, { topicId, kind: "GITHUB", location });

  /** A fact as a test puts it there. */
  async function fact(
    owner: { userId: string },
    topicId: string,
    about: string,
    more: { status?: "CURRENT" | "DISPUTED" | "SUPERSEDED" | "WRONG"; day?: number; statement?: string } = {},
  ): Promise<string> {
    const row = await db.client.topicFact.create({
      data: {
        userId: owner.userId,
        topicId,
        about,
        statement: more.statement ?? "is so",
        source: "USER",
        sourceLabel: "you",
        sourceDate: new Date(Date.UTC(2026, 0, more.day ?? 1)),
        status: more.status ?? "CURRENT",
      },
    });
    return row.topicFactId;
  }
  const stored = (topicFactId: string) => db.client.topicFact.findUnique({ where: { topicFactId } });

  /** A passage as a test puts it there. */
  async function passage(
    owner: { userId: string },
    src: { topicId: string; topicSourceId: string },
    path: string,
    more: { ordinal?: number; documentId?: string; model?: string } = {},
  ): Promise<string> {
    const row = await db.client.topicPassage.create({
      data: {
        userId: owner.userId,
        topicId: src.topicId,
        topicSourceId: src.topicSourceId,
        path,
        documentId: more.documentId ?? null,
        ref: "abc1234",
        refDate: new Date(),
        ordinal: more.ordinal ?? 0,
        text: path,
        embeddingModel: more.model ?? null,
      },
    });
    return row.topicPassageId;
  }
  const passagesOf = async (topicSourceId: string) =>
    (await db.client.topicPassage.findMany({ where: { topicSourceId }, orderBy: [{ path: "asc" }, { ordinal: "asc" }] })).map(
      (p) => `${p.path}#${p.ordinal}@${p.topicId}`,
    );

  it("gets the owner's fact by its id; another user's is none", async () => {
    const own = await fact(mine, await topic(mine, "Acme"), "Launch");
    const other = await fact(theirs, await topic(theirs, "Acme"), "Launch");
    expect((await topics.facts.tryGet(db.client, mine, own))?.topicFactId).toBe(own);
    expect(await topics.facts.tryGet(db.client, mine, other)).toBeNull();
    expect((await topics.facts.tryGet(db.client, ANY_OWNER, other))?.topicFactId).toBe(other);
  });

  it("lists the owner's facts with the caller's filters, order and page; the first in that order", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    const theirsTopic = await topic(theirs, "Acme");
    // Each left-out one comes first in the order asked: a filter not kept would show it.
    await fact(theirs, theirsTopic, "A", { day: 9 });
    await fact(mine, beta, "A", { day: 9 });
    await fact(mine, acme, "A", { day: 9, status: "WRONG" });
    const b = await fact(mine, acme, "B", { day: 5 });
    const c = await fact(mine, acme, "C", { day: 3 });
    const d = await fact(mine, acme, "D", { day: 1 });
    const asked = { where: { topicId: { in: [acme, theirsTopic] }, status: { not: "WRONG" as const } }, orderBy: { sourceDate: "desc" as const } };
    expect((await topics.facts.list(db.client, mine, asked)).map((f) => f.topicFactId)).toEqual([b, c, d]);
    expect((await topics.facts.list(db.client, mine, { ...asked, take: 2 })).map((f) => f.topicFactId)).toEqual([b, c]);
    expect((await topics.facts.list(db.client, mine, { ...asked, skip: 1, take: 1 })).map((f) => f.topicFactId)).toEqual([c]);
    expect(await topics.facts.list(db.client, mine, { ...asked, select: { about: true } })).toEqual([{ about: "B" }, { about: "C" }, { about: "D" }]);
    expect((await topics.facts.first(db.client, mine, asked))?.topicFactId).toBe(b);
    expect((await topics.facts.first(db.client, mine, { ...asked, orderBy: { sourceDate: "asc" } }))?.topicFactId).toBe(d);
    expect(await topics.facts.first(db.client, mine, { where: { topicId: theirsTopic } })).toBeNull();
    expect((await topics.facts.list(db.client, ANY_OWNER, { where: { topicId: theirsTopic } })).map((f) => f.about)).toEqual(["A"]);
  });

  it("counts the owner's facts of the topics asked that the filters answer, by topic", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    const gamma = await topic(mine, "Gamma");
    const theirsTopic = await topic(theirs, "Acme");
    await fact(mine, acme, "A", { status: "DISPUTED" });
    await fact(mine, acme, "B", { status: "DISPUTED" });
    await fact(mine, acme, "C");
    await fact(mine, beta, "A", { status: "DISPUTED" });
    await fact(mine, gamma, "A", { status: "DISPUTED" });
    await fact(theirs, theirsTopic, "A", { status: "DISPUTED" });
    const counts = async (ids: string[], owner: typeof mine | typeof ANY_OWNER = mine) =>
      Object.fromEntries((await topics.facts.countsByTopic(db.client, owner, ids, { status: "DISPUTED" })).map((r) => [r.topicId, r._count._all]));
    expect(await counts([acme, beta, theirsTopic])).toEqual({ [acme]: 2, [beta]: 1 });
    expect(Object.fromEntries((await topics.facts.countsByTopic(db.client, mine, [acme])).map((r) => [r.topicId, r._count._all]))).toEqual({
      [acme]: 3,
    });
    expect(await counts([theirsTopic], ANY_OWNER)).toEqual({ [theirsTopic]: 1 });
  });

  it("makes a fact the user's, never with an id or owner of the data's", async () => {
    const acme = await topic(mine, "Acme");
    const taken = await fact(theirs, await topic(theirs, "Acme"), "Theirs");
    const made = await topics.facts.create(db.client, mine, {
      ...({ userId: theirs.userId, topicFactId: taken } as object),
      topicId: acme,
      about: "Launch",
      statement: "March",
      source: "EMAIL",
      sourceId: "<m1@example.com>",
      sourceLabel: "Maria",
      sourceDate: new Date("2026-03-01T00:00:00Z"),
      status: "DISPUTED",
      pinned: true,
    });
    expect(made.topicFactId).not.toBe(taken);
    expect(await stored(made.topicFactId)).toMatchObject({
      userId: mine.userId,
      topicId: acme,
      about: "Launch",
      statement: "March",
      source: "EMAIL",
      sourceId: "<m1@example.com>",
      sourceLabel: "Maria",
      status: "DISPUTED",
      pinned: true,
    });
    expect((await stored(taken))?.about).toBe("Theirs");
  });

  it("changes and deletes the owner's fact by its id, never its id or owner; another user's is none", async () => {
    const acme = await topic(mine, "Acme");
    const own = await fact(mine, acme, "Launch");
    const besides = await fact(mine, acme, "Budget");
    const other = await fact(theirs, await topic(theirs, "Acme"), "Launch");
    const changed = await topics.facts.update(db.client, mine, own, {
      ...({ userId: theirs.userId, topicFactId: other } as object),
      statement: "April",
      status: "SUPERSEDED",
      supersededById: besides,
    });
    expect(changed).toMatchObject({ topicFactId: own, userId: mine.userId, statement: "April", status: "SUPERSEDED", supersededById: besides });
    expect(await stored(own)).toMatchObject({ userId: mine.userId, statement: "April", status: "SUPERSEDED" });
    expect(await stored(besides)).toMatchObject({ statement: "is so", status: "CURRENT" });
    await expect(topics.facts.update(db.client, mine, other, { statement: "April" })).rejects.toThrow();
    expect(await stored(other)).toMatchObject({ userId: theirs.userId, statement: "is so" });

    await expect(topics.facts.delete(db.client, mine, other)).rejects.toThrow();
    expect(await stored(other)).not.toBeNull();
    await topics.facts.delete(db.client, mine, own);
    expect(await stored(own)).toBeNull();
    expect(await stored(besides)).not.toBeNull();
  });

  it("restores the user's fact as it was under its id, made again if it is gone; another user's is never touched", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    const own = await fact(mine, acme, "Launch", { statement: "April", status: "SUPERSEDED" });
    const gone = await fact(mine, acme, "Budget");
    await db.client.topicFact.delete({ where: { topicFactId: gone } });
    const other = await fact(theirs, await topic(theirs, "Acme"), "Launch");
    const was = {
      topicId: beta,
      about: "Launch",
      statement: "March",
      source: "EMAIL" as const,
      sourceId: "<m1@example.com>",
      sourceLabel: "Maria",
      sourceDate: new Date("2026-03-01T00:00:00Z"),
      quote: "in March",
      status: "CURRENT" as const,
      supersededById: null,
      pinned: true,
      runId: null,
    };
    await topics.facts.restore(db.client, mine, own, { ...was, ...({ userId: theirs.userId } as object) });
    expect(await stored(own)).toMatchObject({ ...was, topicFactId: own, userId: mine.userId });
    await topics.facts.restore(db.client, mine, gone, { ...was, about: "Budget" });
    expect(await stored(gone)).toMatchObject({ ...was, about: "Budget", topicFactId: gone, userId: mine.userId });
    // Another user's id: left as it is (whether the write says so or refuses).
    await topics.facts.restore(db.client, mine, other, was).catch(() => undefined);
    expect(await stored(other)).toMatchObject({ userId: theirs.userId, about: "Launch", statement: "is so", status: "CURRENT" });
  });

  it("writes facts in the caller's transaction: undone with it", async () => {
    const acme = await topic(mine, "Acme");
    const own = await fact(mine, acme, "Launch");
    const kept = await fact(mine, acme, "Budget");
    let made = "";
    await expect(
      db.client.$transaction(async (tx) => {
        made = (await topics.facts.create(tx, mine, { topicId: acme, about: "New", statement: "x", source: "USER", sourceLabel: "you", sourceDate: new Date() }))
          .topicFactId;
        await topics.facts.update(tx, mine, own, { statement: "changed" });
        await topics.facts.delete(tx, mine, kept);
        await topics.facts.restore(tx, mine, own, {
          topicId: acme,
          about: "Launch",
          statement: "restored",
          source: "USER",
          sourceLabel: "you",
          sourceDate: new Date(),
        });
        expect(await topics.facts.tryGet(tx, mine, made)).not.toBeNull();
        expect(await topics.facts.tryGet(db.client, mine, made)).toBeNull();
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(made).not.toBe("");
    expect(await stored(made)).toBeNull();
    expect(await stored(own)).toMatchObject({ statement: "is so" });
    expect(await stored(kept)).not.toBeNull();
  });

  it("lists and counts the owner's passages with the caller's filters, order, page and distinct", async () => {
    const acme = await topic(mine, "Acme");
    const src = await source(mine, acme, "acme/specs");
    const besides = await source(mine, acme, "acme/notes");
    const other = await source(theirs, await topic(theirs, "Acme"), "acme/specs");
    // Each left-out one comes first in the order asked.
    await passage(theirs, other, "a.md", { documentId: "d0", model: "m1" });
    await passage(mine, besides, "a.md", { documentId: "d0", model: "m1" });
    await passage(mine, src, "a.md", { model: "m1" });
    await passage(mine, src, "b.md", { ordinal: 1, documentId: "d1", model: "m1" });
    await passage(mine, src, "b.md", { ordinal: 0, documentId: "d1", model: "m1" });
    await passage(mine, src, "c.md", { documentId: "d2", model: "m2" });
    const asked = {
      where: { topicSourceId: { in: [src.topicSourceId, other.topicSourceId] }, documentId: { not: null } },
      orderBy: [{ path: "asc" as const }, { ordinal: "asc" as const }],
    };
    expect((await topics.passages.list(db.client, mine, asked)).map((p) => `${p.path}#${p.ordinal}`)).toEqual(["b.md#0", "b.md#1", "c.md#0"]);
    expect((await topics.passages.list(db.client, mine, { ...asked, take: 1, skip: 1 })).map((p) => `${p.path}#${p.ordinal}`)).toEqual(["b.md#1"]);
    expect(
      await topics.passages.list(db.client, mine, { ...asked, select: { documentId: true, path: true }, distinct: ["documentId"] }),
    ).toEqual([
      { documentId: "d1", path: "b.md" },
      { documentId: "d2", path: "c.md" },
    ]);
    const withSource = await topics.passages.list(db.client, mine, { ...asked, where: { ...asked.where, source: { location: "acme/specs" } }, include: { source: true } });
    expect(withSource.map((p) => p.source.location)).toEqual(["acme/specs", "acme/specs", "acme/specs"]);
    expect(await topics.passages.count(db.client, mine, { topicId: acme, embeddingModel: "m1" })).toBe(4);
    expect(await topics.passages.count(db.client, mine, { topicSourceId: other.topicSourceId })).toBe(0);
    expect(await topics.passages.count(db.client, mine)).toBe(5);
    expect(await topics.passages.count(db.client, ANY_OWNER, { topicSourceId: other.topicSourceId })).toBe(1);
  });

  it("removes the owner's passages of a source that the filters answer, in a batch transaction too; another user's stay", async () => {
    const acme = await topic(mine, "Acme");
    const src = await source(mine, acme, "acme/specs");
    const besides = await source(mine, acme, "acme/notes");
    const other = await source(theirs, await topic(theirs, "Acme"), "acme/specs");
    await passage(mine, src, "a.md");
    await passage(mine, src, "b.md");
    await passage(mine, src, "c.md");
    await passage(mine, besides, "a.md");
    await passage(theirs, other, "a.md");
    expect((await topics.passages.removeOfSource(db.client, mine, src.topicSourceId, { path: { notIn: ["b.md", "c.md"] } })).count).toBe(1);
    expect(await passagesOf(src.topicSourceId)).toEqual([`b.md#0@${acme}`, `c.md#0@${acme}`]);
    expect(await passagesOf(besides.topicSourceId)).toEqual([`a.md#0@${acme}`]);
    expect((await topics.passages.removeOfSource(db.client, mine, other.topicSourceId)).count).toBe(0);
    expect(await passagesOf(other.topicSourceId)).toHaveLength(1);

    const [removed] = await db.client.$transaction([
      topics.passages.removeOfSource(db.client, mine, src.topicSourceId, { path: "b.md" }),
      db.client.topicPassage.count(),
    ]);
    expect(removed.count).toBe(1);
    expect(await passagesOf(src.topicSourceId)).toEqual([`c.md#0@${acme}`]);
    await expect(
      db.client.$transaction([topics.passages.removeOfSource(db.client, mine, src.topicSourceId), db.client.$executeRaw`SELECT 1/0`]),
    ).rejects.toThrow();
    expect(await passagesOf(src.topicSourceId)).toEqual([`c.md#0@${acme}`]);
    expect((await topics.passages.removeOfSource(db.client, mine, src.topicSourceId)).count).toBe(1);
    expect(await passagesOf(src.topicSourceId)).toEqual([]);
  });

  it("moves the owner's passages of a source to another topic; others stay where they are", async () => {
    const acme = await topic(mine, "Acme");
    const beta = await topic(mine, "Beta");
    const src = await source(mine, acme, "acme/specs");
    const besides = await source(mine, acme, "acme/notes");
    const theirsTopic = await topic(theirs, "Acme");
    const other = await source(theirs, theirsTopic, "acme/specs");
    await passage(mine, src, "a.md");
    await passage(mine, src, "b.md");
    await passage(mine, besides, "a.md");
    await passage(theirs, other, "a.md");
    await topics.passages.moveWithSource(db.client, mine, src.topicSourceId, beta);
    expect(await passagesOf(src.topicSourceId)).toEqual([`a.md#0@${beta}`, `b.md#0@${beta}`]);
    expect(await passagesOf(besides.topicSourceId)).toEqual([`a.md#0@${acme}`]);
    await topics.passages.moveWithSource(db.client, mine, other.topicSourceId, beta);
    expect(await passagesOf(other.topicSourceId)).toEqual([`a.md#0@${theirsTopic}`]);
    await expect(
      db.client.$transaction(async (tx) => {
        await topics.passages.moveWithSource(tx, mine, src.topicSourceId, acme);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(await passagesOf(src.topicSourceId)).toEqual([`a.md#0@${beta}`, `b.md#0@${beta}`]);
  });
});
