import { type RunStatusName } from "@realentity/storm-shared";
import { type Db, type UserOwner } from "./resolver";

/** A pipeline's latest real run, with how many of its steps failed. */
export interface LatestRun {
  pipelineId: string;
  runId: string;
  status: RunStatusName;
  failedSteps: number;
  startedAt: Date;
}

/** One line of where the money went (M19-T3): a step type, or "reflection", "builder", "topic backfill", by the model. */
export interface LlmCostRow {
  source: string;
  /** The models of a call, in order of first use ("claude-haiku-5-5 + claude-sonnet-5-5": the fallback answered too). */
  model: string;
  calls: number;
  costUsd: number;
}

/**
 * M74-T9d, one way in for what runs report (docs/design.md §9): the only code that sums up runs, their steps and what
 * the LLM cost. Every call is about the user's own: their runs (`Runs.userId`), their reflections, builder chats, topic
 * backfills and topics' upkeep.
 */
export const runs = {
  /** Each of the user's pipelines' latest real run (dry runs aside), with its failed steps: one per pipeline. */
  latestPerPipeline: (db: Db, owner: UserOwner): Promise<LatestRun[]> =>
    db.$queryRaw<LatestRun[]>`
      SELECT latest.*,
        (SELECT COUNT(*)::int FROM "Steps" s WHERE s."runId" = latest."runId" AND s."status" = 'FAILED') AS "failedSteps"
      FROM (
        -- The latest run of each pipeline first: its steps are counted for those runs only, not for the whole history.
        SELECT DISTINCT ON (v."pipelineId") v."pipelineId", r."runId", r."status"::text AS status, r."startedAt"
        FROM "Runs" r
        JOIN "PipelineVersions" v ON v."pipelineVersionId" = r."pipelineVersionId"
        WHERE r."userId" = ${owner.userId}::uuid AND r."dryRun" = false
        ORDER BY v."pipelineId", r."startedAt" DESC, r."runId" DESC
      ) latest`,

  /** Each of these runs' LLM cost, the sum of its steps' usage, by run (the user's runs only; one without steps: none). */
  async costs(db: Db, owner: UserOwner, runIds: readonly string[]): Promise<Map<string, number>> {
    if (runIds.length === 0) return new Map();
    const rows = await db.$queryRaw<{ runId: string; cost: number }[]>`
      SELECT s."runId", COALESCE(SUM((s."llmUsage"->>'costUsd')::float), 0) AS cost
      FROM "Steps" s JOIN "Runs" r ON r."runId" = s."runId"
      WHERE s."runId" = ANY(${[...runIds]}::uuid[]) AND r."userId" = ${owner.userId}::uuid
      GROUP BY s."runId"`;
    return new Map(rows.map((r) => [r.runId, Number(r.cost)]));
  },

  /** What each run of the user's pipeline started since `since` cost (its steps' LLM usage), and whether it was a dry run. */
  async costsOfPipeline(db: Db, owner: UserOwner, pipelineId: string, since: Date): Promise<{ dryRun: boolean; cost: number }[]> {
    const rows = await db.$queryRaw<{ dryRun: boolean; cost: number }[]>`
      SELECT r."dryRun", COALESCE(SUM((s."llmUsage"->>'costUsd')::float), 0) AS cost
      FROM "Runs" r
      JOIN "PipelineVersions" v ON v."pipelineVersionId" = r."pipelineVersionId"
      LEFT JOIN "Steps" s ON s."runId" = r."runId"
      WHERE v."pipelineId" = ${pipelineId}::uuid AND r."userId" = ${owner.userId}::uuid AND r."startedAt" >= ${since}
      GROUP BY r."runId", r."dryRun"`;
    return rows.map((r) => ({ dryRun: r.dryRun, cost: Number(r.cost) }));
  },

  /**
   * What the user's LLM calls cost since `since`: steps (Step.llmUsage), reflections (Reflection.llmUsage), builder
   * chats (BuilderMessage.llmUsage) and topic backfills (TopicBackfill.llmUsage, M43-T5).
   */
  async spentSince(db: Db, owner: UserOwner, since: Date): Promise<number> {
    const userId = owner.userId;
    const rows = await db.$queryRaw<{ spent: string | null }[]>`
      SELECT (
        COALESCE((
          SELECT SUM((s."llmUsage"->>'costUsd')::numeric)
          FROM "Steps" s JOIN "Runs" r ON r."runId" = s."runId"
          WHERE r."userId" = ${userId}::uuid AND s."startedAt" >= ${since} AND s."llmUsage" ? 'costUsd'
        ), 0) +
        COALESCE((
          SELECT SUM((f."llmUsage"->>'costUsd')::numeric)
          FROM "Reflections" f
          WHERE f."userId" = ${userId}::uuid AND f."startedAt" >= ${since} AND f."llmUsage" ? 'costUsd'
        ), 0) +
        COALESCE((
          SELECT SUM((m."llmUsage"->>'costUsd')::numeric)
          FROM "BuilderMessages" m JOIN "BuilderChats" c ON c."builderChatId" = m."builderChatId"
          WHERE c."userId" = ${userId}::uuid AND m."dateCreated" >= ${since} AND m."llmUsage" ? 'costUsd'
        ), 0) +
        COALESCE((
          SELECT SUM((b."llmUsage"->>'costUsd')::numeric)
          FROM "TopicBackfills" b
          WHERE b."userId" = ${userId}::uuid AND b."dateCreated" >= ${since} AND b."llmUsage" ? 'costUsd'
        ), 0)
      )::text AS spent`;
    return Number(rows[0]?.spent ?? 0);
  },

  /** What the user's LLM calls cost since `since`, by step type (or reflection, builder, topic backfill) and model, the most first. */
  async spentBySourceSince(db: Db, owner: UserOwner, since: Date): Promise<LlmCostRow[]> {
    const userId = owner.userId;
    const rows = await db.$queryRaw<{ source: string; model: string | null; calls: string; cost: string }[]>`
      WITH usage AS (
        SELECT s."type" AS source, s."llmUsage" AS u
        FROM "Steps" s JOIN "Runs" r ON r."runId" = s."runId"
        WHERE r."userId" = ${userId}::uuid AND s."startedAt" >= ${since} AND s."llmUsage" ? 'costUsd'
        UNION ALL
        SELECT 'reflection', f."llmUsage" FROM "Reflections" f
        WHERE f."userId" = ${userId}::uuid AND f."startedAt" >= ${since} AND f."llmUsage" ? 'costUsd'
        UNION ALL
        SELECT 'builder', m."llmUsage"
        FROM "BuilderMessages" m JOIN "BuilderChats" c ON c."builderChatId" = m."builderChatId"
        WHERE c."userId" = ${userId}::uuid AND m."dateCreated" >= ${since} AND m."llmUsage" ? 'costUsd'
        UNION ALL
        SELECT 'topic backfill', b."llmUsage" FROM "TopicBackfills" b
        WHERE b."userId" = ${userId}::uuid AND b."dateCreated" >= ${since} AND b."llmUsage" ? 'costUsd'
      )
      SELECT source,
        (SELECT string_agg(value, ' + ') FROM jsonb_array_elements_text(COALESCE(u->'models', '[]'::jsonb))) AS model,
        SUM(COALESCE((u->>'calls')::int, 0))::text AS calls,
        SUM((u->>'costUsd')::numeric)::text AS cost
      FROM usage
      GROUP BY 1, 2
      HAVING SUM((u->>'costUsd')::numeric) > 0
      ORDER BY SUM((u->>'costUsd')::numeric) DESC`;
    return rows.map((row) => ({ source: row.source, model: row.model ?? "unknown", calls: Number(row.calls), costUsd: Number(row.cost) }));
  },

  /** What each of the user's topics cost since `since`: its upkeep (M44-T5) and its backfills. The most first. */
  async topicCostsSince(db: Db, owner: UserOwner, since: Date): Promise<{ topicId: string; name: string; costUsd: number }[]> {
    const userId = owner.userId;
    const rows = await db.$queryRaw<{ topicId: string; name: string; cost: string }[]>`
      SELECT t."topicId", t."name"::text AS "name", SUM(c.cost)::text AS cost
      FROM (
        SELECT "topicId", "costUsd"::numeric AS cost FROM "TopicCosts" WHERE "userId" = ${userId}::uuid AND "day" >= ${since}::date
        UNION ALL
        SELECT "topicId", ("llmUsage"->>'costUsd')::numeric FROM "TopicBackfills"
        WHERE "userId" = ${userId}::uuid AND "dateCreated" >= ${since} AND "llmUsage" ? 'costUsd'
      ) c JOIN "Topics" t ON t."topicId" = c."topicId"
      GROUP BY 1, 2
      HAVING SUM(c.cost) > 0
      ORDER BY SUM(c.cost) DESC`;
    return rows.map((r) => ({ topicId: r.topicId, name: r.name, costUsd: Number(r.cost) }));
  },
};
