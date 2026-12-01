import { type Prisma } from "@realentity/storm-db";
import { changeItems, type DataPlan, type StoredData, type StoredItem } from "@realentity/storm-steps";
import { ConflictException } from "@nestjs/common";

type Db = Pick<Prisma.TransactionClient, "dataEntity" | "appFile" | "$executeRaw" | "$queryRaw">;
type Values = Record<string, unknown>;

/**
 * Entities read and written at a time: one each would take a save of many past its transaction's time, all of them
 * more memory than the api has. Fewer when they are large: a batch's JSON is at most this long, or one entity's.
 */
const BATCH = 500;
const BATCH_BYTES = 4_000_000;

/**
 * Prisma (7.10) keeps what it last logged for debugging, the statements' data too, though nothing is logged: 100
 * entries, at least one a statement, for the whole process. Batches that were written would fill the api's memory, so
 * once this much was sent, as many statements of nothing take their place.
 */
const PRISMA_KEEPS = 100;
const SENT_BYTES = 8_000_000;
let sent = 0;

/** M72-T7: an App's saved data, entities no longer in their source too, for `planData` and `changeItems`. */
export function storedData(db: Db, appId: string): StoredData {
  return {
    async counts(types) {
      const rows = await db.dataEntity.groupBy({ by: ["type"], where: { appId, type: { in: [...types] } }, _count: true });
      return new Map(rows.map((row) => [row.type, row._count]));
    },
    async fileCounts(types) {
      const rows = await db.appFile.groupBy({ by: ["type", "field"], where: { appId, type: { in: [...types] }, key: { not: null } }, _count: true });
      return rows.map(({ type, field, _count }) => ({ type, field, count: _count }));
    },
    batches: (type) => batches(db, appId, type),
    async filesOf(type, field, keys) {
      const rows = await db.appFile.findMany({ where: { appId, type, field, key: { in: [...keys] } }, select: { appFileId: true, key: true } });
      return rows.map(({ appFileId, key }) => ({ id: appFileId, key: key! }));
    },
  };
}

/** By key, after the last one read: what was read may be changed, or moved to another type, before the next batch. */
async function* batches(db: Db, appId: string, type: string): AsyncGenerator<StoredItem[]> {
  for (let after: string | null = null; ; ) {
    const page: { id: string; key: string; bytes: number }[] = await db.$queryRaw`
      SELECT "dataEntityId"::text AS "id", "key", octet_length("value"::text) + octet_length("mine"::text) AS "bytes" FROM "DataEntities"
      WHERE "appId" = ${appId}::uuid AND "type" = ${type} AND (${after}::text IS NULL OR "key" > ${after}::text)
      ORDER BY "key" LIMIT ${BATCH}::int`;
    for (let from = 0; from < page.length; ) {
      let [to, bytes] = [from + 1, page[from].bytes];
      while (to < page.length && bytes + page[to].bytes <= BATCH_BYTES) bytes += page[to++].bytes;
      const rows = await db.dataEntity.findMany({
        where: { appId, dataEntityId: { in: page.slice(from, to).map((row) => row.id) } },
        select: { dataEntityId: true, type: true, key: true, value: true, mine: true, stage: true, stageDates: true },
      });
      yield rows.map(({ dataEntityId, value, mine, stageDates, ...item }) => ({
        ...item,
        id: dataEntityId,
        value: (value ?? {}) as Values,
        mine: (mine ?? {}) as Values,
        stageDates: (stageDates ?? {}) as Record<string, string>,
      }));
      from = to;
    }
    if (page.length < BATCH) return;
    after = page[page.length - 1].key;
  }
}

/** One batch. When an entity was last seen stays, and no one is told. */
async function writeItems(db: Db, appId: string, items: StoredItem[]): Promise<void> {
  if (items.length === 0) return;
  const json = JSON.stringify(items);
  const written = await db.$executeRaw`
    UPDATE "DataEntities" AS e
    SET "type" = u."type", "value" = u."value", "mine" = u."mine", "stage" = u."stage", "stageDates" = u."stageDates"
    FROM jsonb_to_recordset(${json}::jsonb)
      AS u("id" uuid, "type" text, "value" jsonb, "mine" jsonb, "stage" text, "stageDates" jsonb)
    WHERE e."dataEntityId" = u."id" AND e."appId" = ${appId}::uuid`;
  if (written !== items.length) throw changedMeanwhile();
  sent += json.length;
  if (sent < SENT_BYTES) return;
  sent = 0;
  for (let i = 0; i < PRISMA_KEEPS; i++) await db.$executeRaw`SELECT 1`;
}

/**
 * M72-T7: a plan the user agreed to, in the save's transaction, its items locked since before they were read: each
 * changed as it was when the plan was made, and what is seen of them has to be the same. `removeFiles`: the rows of
 * these files, which leave the disk too, once it is saved.
 */
export async function writePlan(
  db: Db,
  appId: string,
  plan: DataPlan,
  removeFiles: (of: { type: string; field?: string }) => Promise<void>,
): Promise<void> {
  const data = storedData(db, appId);
  for (const { change, seen } of plan.changes) {
    const again = await changeItems(change, data, async (items, files) => {
      await writeItems(db, appId, items);
      if (files.length === 0) return;
      // Only where it is this entity's, in the field its value was in: another's id in a value moves no file.
      await db.$executeRaw`
        UPDATE "AppFiles" AS f SET "field" = u."to"
        FROM jsonb_to_recordset(${JSON.stringify(files)}::jsonb) AS u("id" uuid, "key" text, "field" text, "to" text)
        WHERE f."appFileId" = u."id" AND f."appId" = ${appId}::uuid AND f."type" = ${change.stored} AND f."field" = u."field" AND f."key" = u."key"`;
    });
    if (!again.same(seen)) throw changedMeanwhile();
  }
  for (const { type, field, to } of plan.fileFields) {
    if (to !== null) await db.appFile.updateMany({ where: { appId, type, field, key: null }, data: { field: to } });
    await removeFiles({ type, field });
  }
  for (const { from, to } of plan.movedTypes) {
    await db.dataEntity.updateMany({ where: { appId, type: from }, data: { type: to } });
    await db.appFile.updateMany({ where: { appId, type: from }, data: { type: to } });
  }
  for (const type of plan.deletedTypes) {
    await removeFiles({ type });
    await db.dataEntity.deleteMany({ where: { appId, type } });
  }
}

/**
 * M52: what the entities of a type hold changed (`change`; null leaves one as it is), in the caller's transaction, its
 * items locked.
 */
export async function changeValues(
  db: Db,
  appId: string,
  type: string,
  change: (item: StoredItem) => { value: Values; mine: Values } | null,
): Promise<void> {
  for await (const batch of batches(db, appId, type)) {
    const changed = batch.flatMap((item) => {
      const now = change(item);
      return now ? [{ ...item, ...now }] : [];
    });
    await writeItems(db, appId, changed);
  }
}

/** How many entities of a type hold something in a field, what a pipeline wrote or the user set. */
export async function countHolding(db: Db, appId: string, type: string, field: string): Promise<number> {
  const [{ held }] = await db.$queryRaw<{ held: number }[]>`
    SELECT count(*)::int AS "held" FROM "DataEntities"
    WHERE "appId" = ${appId}::uuid AND "type" = ${type} AND ("value" ->> ${field}::text IS NOT NULL OR "mine" ->> ${field}::text IS NOT NULL)`;
  return held;
}

/** Nothing can change them while they are locked: if something did, it isn't what the user agreed to. */
function changedMeanwhile(): ConflictException {
  return new ConflictException("The App's data was changed during the save. Nothing was saved: try again");
}
