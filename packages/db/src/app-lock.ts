import { type Prisma } from "./generated/prisma/client";

/**
 * M72-T7: an App's definition and its data change one at a time. A save of the App has it to itself; what changes its
 * data (data.save, the user's edits, its files) shares it, so those run beside each other but never during a save of
 * the App. Each reads the App only once it has the lock, so it never writes by a version that was replaced meanwhile.
 *
 * Advisory locks of the transaction: they are given in the order they are asked for (with row locks, one data.save
 * after another could keep a save of the App waiting), hold back no other row of the App, and go when it ends.
 */
type Db = Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw">;

/** The App (or a pipeline) is being saved, or its data changed, for longer than this could wait. Nothing was changed. */
export class AppBusyError extends Error {
  constructor(busy = "The App is being saved, or its data is being changed") {
    super(`${busy}. Nothing was saved: try again`);
  }
}

/** In a transaction: the App to itself, for a save of it. Waits `waitMs` at most, here and for each item after it. */
export async function lockAppAlone(tx: Db, appId: string, waitMs: number): Promise<void> {
  await waitAtMost(tx, waitMs);
  await busyAfter(() => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`app:${appId}`}, 0))`);
}

/** In a transaction: the App shared, to change its data. Waits `waitMs` at most, here and for each item after it. */
export async function lockAppShared(tx: Db, appId: string, waitMs: number): Promise<void> {
  await waitAtMost(tx, waitMs);
  await busyAfter(() => tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`app:${appId}`}, 0))`);
}

/**
 * In a transaction, before they are read: the items of these types (only these `keys`, when given), so nothing else
 * changes one between its read and its write: another data.save, an edit, or key rotation, which takes no lock of the
 * App. In one order, so two never wait for each other. Only their number is sent back: they may be many.
 */
export async function lockItems(tx: Db, appId: string, types: readonly string[], keys?: readonly string[]): Promise<void> {
  if (types.length === 0 || keys?.length === 0) return;
  await busyAfter(() =>
    keys
      ? tx.$queryRaw`WITH held AS MATERIALIZED (
          SELECT 1 FROM "DataEntities" WHERE "appId" = ${appId}::uuid AND "type" = ANY(${[...types]}) AND "key" = ANY(${[...keys]}) ORDER BY "dataEntityId" FOR UPDATE
        ) SELECT count(*)::int FROM held`
      : tx.$queryRaw`WITH held AS MATERIALIZED (
          SELECT 1 FROM "DataEntities" WHERE "appId" = ${appId}::uuid AND "type" = ANY(${[...types]}) ORDER BY "dataEntityId" FOR UPDATE
        ) SELECT count(*)::int FROM held`,
  );
}

/**
 * In a transaction, before its versions are read: the user's pipeline, for a save, a new draft or a discarded one.
 * They replace or delete its draft, which a save may be making its next version. Its App's lock, when it needs that
 * too, is taken first. What only refers to the pipeline doesn't wait.
 */
export async function lockPipeline(tx: Db, userId: string, pipelineId: string, waitMs: number): Promise<void> {
  await waitAtMost(tx, waitMs);
  await busyAfter(
    () => tx.$queryRaw`SELECT 1 AS held FROM "Pipelines" WHERE "pipelineId" = ${pipelineId}::uuid AND "userId" = ${userId}::uuid FOR NO KEY UPDATE`,
    "The pipeline is being saved",
  );
}

async function waitAtMost(tx: Db, waitMs: number): Promise<void> {
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${waitMs}ms`}, true)`;
}

/** PostgreSQL's lock_not_available (55P03) is what lock_timeout gives. */
async function busyAfter(wait: () => Promise<unknown>, busy?: string): Promise<void> {
  try {
    await wait();
  } catch (error) {
    if (error instanceof Error && /55P03|lock timeout/.test(error.message)) throw new AppBusyError(busy);
    throw error;
  }
}
