import { ANY_OWNER, createPrismaConnection, topics, type PrismaConnection } from "@realentity/storm-db";

/** A 1024-dimension vector (the column's) leaning towards `axis`, as far off as `off` (0: exactly it). */
function towards(axis: number, off = 0): number[] {
  const v = new Array<number>(1024).fill(0);
  v[axis] = 1;
  v[(axis + 1) % 1024] = off;
  return v;
}
const text = (v: number[]) => `[${v.join(",")}]`;

// M74-T9d, one way in: the vectors of the topics' facts and the passages of their sources go through the resolver of
// topics, within the owner's: a fact's embedding written by its id, the facts' distances, the closest passages (by
// vector or by words) of the topics asked, and a new passage only of the user's source.
describe("the resolver of topics: facts' and passages' vectors, only the owner's (M74)", () => {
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
  const source = (owner: { userId: string }, topicId: string, location: string, title = "") =>
    topics.sources.create(db.client, owner, { topicId, kind: "GITHUB", location, title });

  async function fact(
    owner: { userId: string },
    topicId: string,
    about: string,
    embedding?: { vector: number[]; model: string },
  ): Promise<string> {
    const { topicFactId } = await db.client.topicFact.create({
      data: { userId: owner.userId, topicId, about, statement: "is so", source: "USER", sourceLabel: "you", sourceDate: new Date() },
    });
    if (embedding) {
      await db.client.$executeRaw`
        UPDATE "TopicFacts" SET "embedding" = ${text(embedding.vector)}::vector, "embeddingModel" = ${embedding.model}
        WHERE "topicFactId" = ${topicFactId}::uuid`;
    }
    return topicFactId;
  }
  type StoredFact = { embedding: string | null; embeddingModel: string | null; embeddingOf: string | null };
  const storedFact = async (topicFactId: string) =>
    (
      await db.client.$queryRaw<StoredFact[]>`
        SELECT "embedding"::text AS "embedding", "embeddingModel", "embeddingOf" FROM "TopicFacts" WHERE "topicFactId" = ${topicFactId}::uuid`
    )[0];

  /** A passage as a test puts it there. */
  async function passage(
    owner: { userId: string },
    src: { topicId: string; topicSourceId: string },
    body: string,
    more: { path?: string; ordinal?: number; heading?: string; vector?: number[]; model?: string } = {},
  ): Promise<void> {
    await db.client.$executeRaw`
      INSERT INTO "TopicPassages" ("topicPassageId", "userId", "topicId", "topicSourceId", "path", "ref", "refDate", "heading", "ordinal", "text", "embedding", "embeddingModel")
      VALUES (gen_random_uuid(), ${owner.userId}::uuid, ${src.topicId}::uuid, ${src.topicSourceId}::uuid, ${more.path ?? "docs/a.md"}, 'abc1234',
              ${new Date()}, ${more.heading ?? ""}, ${more.ordinal ?? 0}, ${body},
              ${more.vector ? text(more.vector) : null}::vector, ${more.vector ? (more.model ?? "m1") : null})`;
  }

  it("embeds the owner's fact by its id: its vector, model and text; never another user's", async () => {
    const acme = await topic(mine, "Acme");
    const own = await fact(mine, acme, "Launch");
    const besides = await fact(mine, acme, "Budget");
    const other = await fact(theirs, await topic(theirs, "Acme"), "Launch");
    const vector = towards(3, 0.5);
    expect(await topics.facts.setEmbedding(db.client, mine, own, { vector, model: "m2", of: "Launch: is so" })).toBe(1);
    expect(await storedFact(own)).toEqual({ embedding: text(vector), embeddingModel: "m2", embeddingOf: "Launch: is so" });
    expect(await storedFact(besides)).toEqual({ embedding: null, embeddingModel: null, embeddingOf: null });
    expect(await topics.facts.setEmbedding(db.client, mine, other, { vector, model: "m2", of: "Launch: is so" })).toBe(0);
    expect(await storedFact(other)).toEqual({ embedding: null, embeddingModel: null, embeddingOf: null });
    expect(await topics.facts.setEmbedding(db.client, ANY_OWNER, other, { vector, model: "m2", of: "x" })).toBe(1);
    expect(await storedFact(other)).toEqual({ embedding: text(vector), embeddingModel: "m2", embeddingOf: "x" });
  });

  it("gives the distances of the owner's facts asked that have a vector of the model", async () => {
    const acme = await topic(mine, "Acme");
    const same = await fact(mine, acme, "Same", { vector: towards(0), model: "m1" });
    const across = await fact(mine, acme, "Across", { vector: towards(1), model: "m1" });
    const otherModel = await fact(mine, acme, "Other model", { vector: towards(0), model: "m2" });
    const notAsked = await fact(mine, acme, "Not asked", { vector: towards(0), model: "m1" });
    const other = await fact(theirs, await topic(theirs, "Acme"), "Theirs", { vector: towards(0), model: "m1" });
    const asked = [same, across, otherModel, other];
    const distances = new Map(
      (await topics.facts.distances(db.client, mine, asked, "m1", towards(0))).map((r) => [r.topicFactId, r.distance]),
    );
    expect([...distances.keys()].sort()).toEqual([same, across].sort());
    expect(distances.get(same)).toBeCloseTo(0, 6);
    expect(distances.get(across)).toBeCloseTo(1, 6);
    expect(distances.has(notAsked)).toBe(false);
    expect((await topics.facts.distances(db.client, mine, asked, "m2", towards(1))).map((r) => [r.topicFactId, r.distance])).toEqual([
      [otherModel, 1],
    ]);
    expect((await topics.facts.distances(db.client, ANY_OWNER, asked, "m1", towards(0))).map((r) => r.topicFactId).sort()).toEqual(
      [same, across, other].sort(),
    );
  });

  it("finds the user's passages of the topics closest to a vector of the model, the closest first, as many as asked", async () => {
    const acme = await topic(mine, "Acme");
    const src = await source(mine, acme, "acme/specs", "Specs");
    await passage(mine, src, "far", { vector: towards(0, 3), path: "far.md" });
    await passage(mine, src, "closest", { vector: towards(0), path: "closest.md", heading: "Decision", ordinal: 2 });
    await passage(mine, src, "nearer", { vector: towards(0, 0.2) });
    await passage(mine, src, "near", { vector: towards(0, 0.5) });
    await passage(mine, src, "other model", { vector: towards(0), model: "m2" });
    await passage(mine, src, "no vector");
    // Another source of the same topic: each passage with its own source's title and location.
    await passage(mine, await source(mine, acme, "acme/notes", "Notes"), "from notes", { vector: towards(0, 10) });
    const beta = await topic(mine, "Beta");
    await passage(mine, await source(mine, beta, "beta/specs"), "other topic", { vector: towards(0) });
    const theirsTopic = await topic(theirs, "Acme");
    await passage(theirs, await source(theirs, theirsTopic, "acme/specs"), "theirs", { vector: towards(0) });

    const found = await topics.passages.closest(db.client, mine, [acme], "m1", towards(0), 3);
    expect(found.map((p) => p.text)).toEqual(["closest", "nearer", "near"]);
    expect(found[0]).toEqual({
      topicId: acme,
      kind: "GITHUB",
      title: "Specs",
      location: "acme/specs",
      path: "closest.md",
      ref: "abc1234",
      heading: "Decision",
      text: "closest",
    });
    expect((await topics.passages.closest(db.client, mine, [acme], "m1", towards(0), 10)).map((p) => p.text)).toEqual([
      "closest",
      "nearer",
      "near",
      "far",
      "from notes",
    ]);
    expect((await topics.passages.closest(db.client, mine, [acme], "m1", towards(0), 10)).at(-1)).toMatchObject({
      title: "Notes",
      location: "acme/notes",
    });
    expect((await topics.passages.closest(db.client, mine, [acme], "m1", towards(1), 2)).map((p) => p.text)).toEqual(["from notes", "far"]);
    expect((await topics.passages.closest(db.client, mine, [acme], "m2", towards(0), 10)).map((p) => p.text)).toEqual(["other model"]);
    expect((await topics.passages.closest(db.client, mine, [beta], "m1", towards(0), 10)).map((p) => p.text)).toEqual(["other topic"]);
    expect((await topics.passages.closest(db.client, mine, [theirsTopic], "m1", towards(0), 10)).map((p) => p.text)).toEqual([]);
  });

  it("finds the user's passages of the topics by their words, the best first, then by path and place, as many as asked", async () => {
    const acme = await topic(mine, "Acme");
    const src = await source(mine, acme, "acme/specs", "Specs");
    await passage(mine, src, "postgres", { path: "b.md", ordinal: 0 });
    await passage(mine, src, "postgres", { path: "a.md", ordinal: 1, heading: "one" });
    await passage(mine, src, "postgres", { path: "a.md", ordinal: 0, heading: "zero" });
    await passage(mine, src, "postgres database postgres", { path: "z.md", ordinal: 5 });
    await passage(mine, src, "nothing alike", { path: "0.md" });
    await passage(mine, src, "rationale", { path: "c.md", heading: "Postgres" });
    const beta = await topic(mine, "Beta");
    await passage(mine, await source(mine, beta, "beta/specs"), "postgres database", { path: "beta.md" });
    const theirsTopic = await topic(theirs, "Acme");
    await passage(theirs, await source(theirs, theirsTopic, "acme/specs"), "postgres database", { path: "theirs.md" });

    const found = await topics.passages.matching(db.client, mine, [acme], "postgres | database", 10);
    // The heading is matched too (c.md); equals by path, then by place in the file.
    expect(found.map((p) => `${p.path}#${p.heading}#${p.text}`)).toEqual([
      "z.md##postgres database postgres",
      "a.md#zero#postgres",
      "a.md#one#postgres",
      "b.md##postgres",
      "c.md#Postgres#rationale",
    ]);
    expect(found[0]).toMatchObject({ topicId: acme, kind: "GITHUB", title: "Specs", location: "acme/specs", ref: "abc1234" });
    expect((await topics.passages.matching(db.client, mine, [acme], "postgres | database", 2)).map((p) => p.path)).toEqual([
      "z.md",
      "a.md",
    ]);
    expect((await topics.passages.matching(db.client, mine, [beta], "postgres | database", 10)).map((p) => p.path)).toEqual(["beta.md"]);
    expect(await topics.passages.matching(db.client, mine, [theirsTopic], "postgres | database", 10)).toEqual([]);
  });

  it("adds a passage of the user's source, of its topic, with its vector or none; another user's source gets none", async () => {
    const acme = await topic(mine, "Acme");
    const src = await source(mine, acme, "acme/specs");
    // Another of the user's topics and sources, made later: none of the passages is theirs.
    const besides = await source(mine, await topic(mine, "Beta"), "beta/specs");
    const other = await source(theirs, await topic(theirs, "Acme"), "acme/specs");
    const refDate = new Date("2026-03-04T05:06:07.890Z");
    const vector = towards(9, 0.5);
    const one = {
      path: "docs/adr.md",
      documentId: "file-1",
      ref: "abc1234",
      refDate,
      heading: "Decision",
      ordinal: 3,
      text: "We use Postgres.",
    };
    expect(await topics.passages.add(db.client, mine, src.topicSourceId, { ...one, embedding: { vector, model: "m1" } })).toBe(1);
    expect(await topics.passages.add(db.client, mine, src.topicSourceId, { ...one, documentId: null, ordinal: 4, embedding: null })).toBe(
      1,
    );
    expect(await topics.passages.add(db.client, mine, other.topicSourceId, { ...one, embedding: null })).toBe(0);
    type Row = {
      userId: string;
      topicId: string;
      path: string;
      documentId: string | null;
      ref: string;
      refDate: Date;
      heading: string;
      ordinal: number;
      text: string;
      embedding: string | null;
      embeddingModel: string | null;
    };
    const rows = await db.client.$queryRaw<Row[]>`
      SELECT "userId"::text, "topicId"::text, "path", "documentId", "ref", "refDate", "heading", "ordinal", "text", "embedding"::text AS "embedding", "embeddingModel"
      FROM "TopicPassages" WHERE "topicSourceId" = ANY(${[src.topicSourceId, besides.topicSourceId, other.topicSourceId]}::uuid[]) ORDER BY "ordinal"`;
    const where = {
      userId: mine.userId,
      topicId: acme,
      path: "docs/adr.md",
      ref: "abc1234",
      refDate,
      heading: "Decision",
      text: "We use Postgres.",
    };
    expect(rows).toEqual([
      { ...where, documentId: "file-1", ordinal: 3, embedding: text(vector), embeddingModel: "m1" },
      { ...where, documentId: null, ordinal: 4, embedding: null, embeddingModel: null },
    ]);
  });
});
