import { randomUUID } from "node:crypto";
import { ANY_OWNER, createPrismaConnection, examples, type PrismaConnection } from "@realentity/storm-db";

/** A 1024-dimension vector (the column's) leaning towards `axis`, as far off as `off` (0: exactly it). */
function towards(axis: number, off = 0): number[] {
  const v = new Array<number>(1024).fill(0);
  v[axis] = 1;
  v[(axis + 1) % 1024] = off;
  return v;
}

// M74-T9d, one way in: the resolver of examples keeps every read and write within the owner's; the closest examples are
// of the step type and the model asked, the closest first, as many as asked; the backfill's are the oldest first.
describe("the resolver of examples: only the owner's (M74)", () => {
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

  /** An example as a test puts it there (the resolver adds only approved ones, by proposal). */
  async function example(
    owner: { userId: string },
    output: string,
    more: { stepType?: string; model?: string | null; vector?: number[] | null; dateCreated?: Date; pipelineId?: string } = {},
  ): Promise<string> {
    const exampleId = randomUUID();
    const vector = more.vector === undefined ? towards(0) : more.vector;
    await db.client.$executeRaw`
      INSERT INTO "Examples" ("exampleId", "userId", "stepType", "pipelineId", "context", "output", "embedding", "embeddingModel", "dateCreated")
      VALUES (${exampleId}::uuid, ${owner.userId}::uuid, ${more.stepType ?? "email.draftReply"}, ${more.pipelineId ?? null}::uuid,
              ${`context of ${output}`}, ${output}, ${vector ? `[${vector.join(",")}]` : null}::vector,
              ${more.model === undefined ? "m1" : more.model}, ${more.dateCreated ?? new Date()})`;
    return exampleId;
  }

  type Stored = {
    userId: string;
    stepType: string;
    pipelineId: string | null;
    context: string;
    output: string;
    embedding: string | null;
    embeddingModel: string | null;
    proposalId: string | null;
  };
  const stored = (where: { exampleId?: string; proposalId?: string }) =>
    db.client.$queryRaw<Stored[]>`
      SELECT "userId"::text, "stepType", "pipelineId"::text, "context", "output", "embedding"::text AS "embedding", "embeddingModel", "proposalId"::text
      FROM "Examples"
      WHERE "exampleId" = ${where.exampleId ?? null}::uuid OR "proposalId" = ${where.proposalId ?? null}::uuid`;
  const text = (v: number[]) => `[${v.join(",")}]`;

  it("counts the owner's examples of a step type with a vector of a model", async () => {
    await example(mine, "a");
    await example(mine, "b");
    await example(mine, "other model", { model: "m2" });
    await example(mine, "other step", { stepType: "llm.generate" });
    await example(theirs, "theirs");
    expect(await examples.countEmbedded(db.client, mine, "email.draftReply", "m1")).toBe(2);
    expect(await examples.countEmbedded(db.client, mine, "email.draftReply", "m2")).toBe(1);
    expect(await examples.countEmbedded(db.client, mine, "llm.generate", "m1")).toBe(1);
    expect(await examples.countEmbedded(db.client, theirs, "email.draftReply", "m1")).toBe(1);
    expect(await examples.countEmbedded(db.client, ANY_OWNER, "email.draftReply", "m1")).toBeGreaterThanOrEqual(3);
  });

  it("finds the user's closest examples of the step type and model, the closest first, as many as asked", async () => {
    await example(mine, "far", { vector: towards(0, 3) });
    await example(mine, "closest", { vector: towards(0) });
    await example(mine, "near", { vector: towards(0, 0.5) });
    await example(mine, "nearer", { vector: towards(0, 0.2) });
    // As close, but not the step type, the model, the user's, or embedded.
    await example(mine, "other step", { stepType: "llm.generate" });
    await example(mine, "other model", { model: "m2" });
    await example(mine, "no vector", { vector: null });
    await example(theirs, "theirs");
    const found = await examples.closest(db.client, mine, "email.draftReply", "m1", towards(0), 3);
    expect(found).toEqual([
      { context: "context of closest", output: "closest" },
      { context: "context of nearer", output: "nearer" },
      { context: "context of near", output: "near" },
    ]);
    expect((await examples.closest(db.client, mine, "email.draftReply", "m1", towards(0), 10)).map((e) => e.output)).toEqual([
      "closest",
      "nearer",
      "near",
      "far",
    ]);
    // Closest to another vector: the order turns.
    expect((await examples.closest(db.client, mine, "email.draftReply", "m1", towards(1), 1)).map((e) => e.output)).toEqual(["far"]);
    expect((await examples.closest(db.client, mine, "llm.generate", "m1", towards(0), 3)).map((e) => e.output)).toEqual(["other step"]);
    expect((await examples.closest(db.client, mine, "email.draftReply", "m2", towards(0), 3)).map((e) => e.output)).toEqual([
      "other model",
    ]);
    expect((await examples.closest(db.client, theirs, "email.draftReply", "m1", towards(0), 3)).map((e) => e.output)).toEqual(["theirs"]);
  });

  it("adds an example of the user's, with its vector or none; one of the same proposal and step type stays", async () => {
    const proposalId = randomUUID();
    const pipelineId = randomUUID();
    const vector = towards(5, 0.5);
    const one = { stepType: "email.draftReply", pipelineId, context: "the email", output: "the reply", proposalId };
    expect(await examples.add(db.client, mine, { ...one, embedding: { vector, model: "m1" } })).toBe(1);
    expect(await stored({ proposalId })).toEqual([
      {
        userId: mine.userId,
        stepType: "email.draftReply",
        pipelineId,
        context: "the email",
        output: "the reply",
        embedding: text(vector),
        embeddingModel: "m1",
        proposalId,
      },
    ]);
    // Again, of the same proposal and step type: nothing.
    expect(await examples.add(db.client, mine, { ...one, output: "again", embedding: null })).toBe(0);
    expect((await stored({ proposalId })).map((e) => e.output)).toEqual(["the reply"]);
    // Another step type of it, without a vector: embedded later.
    expect(await examples.add(db.client, theirs, { ...one, stepType: "llm.generate", embedding: null })).toBe(1);
    const added = (await stored({ proposalId })).find((e) => e.stepType === "llm.generate");
    expect(added).toMatchObject({ userId: theirs.userId, embedding: null, embeddingModel: null });
  });

  it("gives the owner's examples without a vector of the model, the oldest first, as many as asked", async () => {
    const noVector = await example(mine, "no vector", { vector: null, model: null, dateCreated: new Date("2026-01-02") });
    const oldModel = await example(mine, "old model", { model: "m0", dateCreated: new Date("2026-01-01") });
    const vectorNoModel = await example(mine, "vector, no model", { model: null, dateCreated: new Date("2026-01-03") });
    await example(mine, "up to date", { dateCreated: new Date("2025-01-01") });
    // Its model says m1, but its vector is gone: embedded again.
    const lost = await example(mine, "lost vector", { vector: null, dateCreated: new Date("2026-01-04") });
    const other = await example(theirs, "theirs", { vector: null, model: null, dateCreated: new Date("2000-01-01") });
    expect(await examples.unembedded(db.client, mine, "m1", 10)).toEqual([
      { exampleId: oldModel, context: "context of old model" },
      { exampleId: noVector, context: "context of no vector" },
      { exampleId: vectorNoModel, context: "context of vector, no model" },
      { exampleId: lost, context: "context of lost vector" },
    ]);
    expect((await examples.unembedded(db.client, mine, "m1", 1)).map((e) => e.exampleId)).toEqual([oldModel]);
    expect((await examples.unembedded(db.client, mine, "m0", 10)).map((e) => e.exampleId)).toContain(noVector);
    expect((await examples.unembedded(db.client, mine, "m0", 10)).map((e) => e.exampleId)).not.toContain(oldModel);
    // Every user's, for the backfill: theirs is the oldest.
    expect((await examples.unembedded(db.client, ANY_OWNER, "m1", 1)).map((e) => e.exampleId)).toEqual([other]);
  });

  it("embeds the owner's example by its id, never another user's", async () => {
    const own = await example(mine, "mine", { vector: null, model: null });
    const besides = await example(mine, "besides", { vector: null, model: null });
    const other = await example(theirs, "theirs", { vector: null, model: null });
    const vector = towards(7, 0.25);
    expect(await examples.setEmbedding(db.client, mine, own, vector, "m3")).toBe(1);
    expect(await stored({ exampleId: own })).toEqual([
      expect.objectContaining({ embedding: text(vector), embeddingModel: "m3", output: "mine" }),
    ]);
    expect(await stored({ exampleId: besides })).toEqual([expect.objectContaining({ embedding: null, embeddingModel: null })]);
    expect(await examples.setEmbedding(db.client, mine, other, vector, "m3")).toBe(0);
    expect(await stored({ exampleId: other })).toEqual([expect.objectContaining({ embedding: null, embeddingModel: null })]);
    expect(await examples.setEmbedding(db.client, ANY_OWNER, other, vector, "m3")).toBe(1);
    expect(await stored({ exampleId: other })).toEqual([expect.objectContaining({ embedding: text(vector), embeddingModel: "m3" })]);
  });

  it("counts the user's examples by step type, in its order", async () => {
    await example(mine, "a", { stepType: "llm.generate" });
    await example(mine, "b", { stepType: "email.draftReply" });
    await example(mine, "c", { stepType: "llm.generate" });
    await example(theirs, "d", { stepType: "email.draftFollowUp" });
    expect((await examples.countsByStepType(db.client, mine)).map((c) => [c.stepType, c._count._all])).toEqual([
      ["email.draftReply", 1],
      ["llm.generate", 2],
    ]);
  });

  it("deletes the user's examples of the pipelines, never another user's or another pipeline's", async () => {
    const [p1, p2, p3] = [randomUUID(), randomUUID(), randomUUID()];
    await example(mine, "p1", { pipelineId: p1 });
    await example(mine, "p2", { pipelineId: p2 });
    const kept = await example(mine, "p3", { pipelineId: p3 });
    const theirsKept = await example(theirs, "theirs p1", { pipelineId: p1 });
    await examples.deleteOfPipelines(db.client, mine, [p1, p2]);
    const left = await db.client.example.findMany({ where: { userId: { in: [mine.userId, theirs.userId] } }, select: { exampleId: true } });
    expect(left.map((e) => e.exampleId).sort()).toEqual([kept, theirsKept].sort());
  });
});
