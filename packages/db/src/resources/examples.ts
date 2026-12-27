import { ownerAnd, ownerWhere, vectorText, type Db, type Owner, type UserOwner } from "./resolver";

/** What an example gives a step: what it was given, and what the user approved. */
export interface ExampleText {
  context: string;
  output: string;
}

/** A new example: an approved output of a step, with its vector when it could be made (else embedded later). */
export interface NewExample {
  stepType: string;
  pipelineId: string;
  context: string;
  output: string;
  /** The vector and the model that made it; none: embedded later (`unembedded`). */
  embedding: { vector: readonly number[]; model: string } | null;
  proposalId: string;
}

/**
 * M74-T9d, one way in for examples (docs/design.md §8 "Few-shot retrieval", §9): the only code that queries them (the
 * table Examples). Every call says whose they are about; the backfill, about every user's (`ANY_OWNER`). An example is
 * found by its closeness to a step's input (pgvector's cosine distance), written by its id.
 */
export const examples = {
  /** How many of the owner's examples of this step type have a vector of this model. */
  countEmbedded: (db: Db, owner: Owner, stepType: string, model: string): Promise<number> =>
    db.example.count({ where: { ...ownerWhere(owner), stepType, embeddingModel: model } }),

  /** How many examples the user has of each step type, by step type. */
  countsByStepType: (db: Db, owner: UserOwner) =>
    db.example.groupBy({ by: ["stepType"], where: { userId: owner.userId }, _count: { _all: true }, orderBy: { stepType: "asc" } }),

  /**
   * The owner's examples of this step type closest to a vector of this model (cosine distance), the closest first, at
   * most `limit`.
   */
  closest: (db: Db, owner: UserOwner, stepType: string, model: string, vector: readonly number[], limit: number): Promise<ExampleText[]> =>
    db.$queryRaw<ExampleText[]>`
      SELECT "context", "output" FROM "Examples"
      WHERE "userId" = ${owner.userId}::uuid AND "stepType" = ${stepType} AND "embeddingModel" = ${model} AND "embedding" IS NOT NULL
      ORDER BY "embedding" <=> ${vectorText(vector)}::vector
      LIMIT ${limit}`,

  /** A new example of the user's; one of this proposal and step type already there stays as it is. How many it added (0 or 1). */
  add: (db: Db, owner: UserOwner, example: NewExample): Promise<number> =>
    db.$executeRaw`
      INSERT INTO "Examples" ("exampleId", "userId", "stepType", "pipelineId", "context", "output", "embedding", "embeddingModel", "proposalId")
      VALUES (gen_random_uuid(), ${owner.userId}::uuid, ${example.stepType}, ${example.pipelineId}::uuid,
              ${example.context}, ${example.output}, ${example.embedding ? vectorText(example.embedding.vector) : null}::vector,
              ${example.embedding?.model ?? null}, ${example.proposalId}::uuid)
      ON CONFLICT ("proposalId", "stepType") DO NOTHING`,

  /** The owner's examples without a vector of this model, the oldest first, at most `limit`: what to embed. */
  unembedded: (db: Db, owner: Owner, model: string, limit: number): Promise<{ exampleId: string; context: string }[]> =>
    db.$queryRaw<{ exampleId: string; context: string }[]>`
      SELECT "exampleId", "context" FROM "Examples"
      WHERE ("embedding" IS NULL OR "embeddingModel" IS DISTINCT FROM ${model}) ${ownerAnd(owner)}
      ORDER BY "dateCreated" LIMIT ${limit}`,

  /** The owner's example (by its id) embedded: its vector and the model that made it. How many it changed (0 or 1). */
  setEmbedding: (db: Db, owner: Owner, exampleId: string, vector: readonly number[], model: string): Promise<number> =>
    db.$executeRaw`
      UPDATE "Examples" SET "embedding" = ${vectorText(vector)}::vector, "embeddingModel" = ${model}
      WHERE "exampleId" = ${exampleId}::uuid ${ownerAnd(owner)}`,

  /** Deletes the user's examples of these pipelines (they go with them). */
  async deleteOfPipelines(db: Db, owner: UserOwner, pipelineIds: readonly string[]): Promise<void> {
    await db.example.deleteMany({ where: { userId: owner.userId, pipelineId: { in: [...pipelineIds] } } });
  },
};
