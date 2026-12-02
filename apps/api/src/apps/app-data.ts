import { type DataEntity, type Prisma } from "@realentity/storm-db";
import { type ReadItems, type StoredItem } from "@realentity/storm-steps";

type Db = Pick<Prisma.TransactionClient, "dataEntity" | "$queryRaw">;

/**
 * Entities read at a time: all of them may take more memory than the api has. Fewer when they are large: a batch's JSON
 * is at most this long, or one entity's.
 */
const BATCH = 500;
const BATCH_BYTES = 4_000_000;

/**
 * M72-T7e: a type's entities, those no longer in their source too, a batch at a time, by key: each batch after the last
 * key of the one before, and only as many as fit in BATCH_BYTES (one larger than that by itself).
 */
export async function* entityBatches(db: Db, appId: string, type: string): AsyncIterable<DataEntity[]> {
  for (let after: string | null = null; ; ) {
    const page: { id: string; key: string; bytes: number }[] = await db.$queryRaw`
      SELECT "dataEntityId"::text AS "id", "key", octet_length("value"::text) + octet_length("mine"::text) AS "bytes" FROM "DataEntities"
      WHERE "appId" = ${appId}::uuid AND "type" = ${type} AND (${after}::text IS NULL OR "key" > ${after}::text)
      ORDER BY "key" LIMIT ${BATCH}::int`;
    for (let from = 0; from < page.length; ) {
      let [to, bytes] = [from + 1, page[from].bytes];
      while (to < page.length && bytes + page[to].bytes <= BATCH_BYTES) bytes += page[to++].bytes;
      yield await db.dataEntity.findMany({ where: { appId, dataEntityId: { in: page.slice(from, to).map((row) => row.id) } }, orderBy: { key: "asc" } });
      from = to;
    }
    if (page.length < BATCH) return;
    after = page[page.length - 1].key;
  }
}

/** M72-T7e: an App's saved data for `dataIssues`. */
export function readItems(db: Db, appId: string): ReadItems {
  return async function* (type) {
    for await (const rows of entityBatches(db, appId, type)) {
      yield rows.map(({ type, key, value, mine, stage, stageDates }) => ({
        type,
        key,
        stage,
        value: (value ?? {}) as StoredItem["value"],
        mine: (mine ?? {}) as StoredItem["mine"],
        stageDates: (stageDates ?? {}) as StoredItem["stageDates"],
      }));
    }
  };
}
