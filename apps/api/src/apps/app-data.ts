import { type Prisma } from "@realentity/storm-db";
import { type ReadItems, type StoredItem } from "@realentity/storm-steps";

type Db = Pick<Prisma.TransactionClient, "dataEntity" | "$queryRaw">;

/**
 * Entities read at a time: all of them may take more memory than the api has. Fewer when they are large: a batch's JSON
 * is at most this long, or one entity's.
 */
const BATCH = 500;
const BATCH_BYTES = 4_000_000;

/** M72-T7e: an App's saved data for `dataIssues`, by key, each batch after the last key of the one before. */
export function readItems(db: Db, appId: string): ReadItems {
  return async function* (type) {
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
          select: { type: true, key: true, value: true, mine: true, stage: true, stageDates: true },
        });
        yield rows.map(({ value, mine, stageDates, ...item }) => ({
          ...item,
          value: (value ?? {}) as StoredItem["value"],
          mine: (mine ?? {}) as StoredItem["mine"],
          stageDates: (stageDates ?? {}) as StoredItem["stageDates"],
        }));
        from = to;
      }
      if (page.length < BATCH) return;
      after = page[page.length - 1].key;
    }
  };
}
