import { type Prisma } from "../generated/prisma/client";
import { typeIdIn, typeIdsIn } from "./part-ids";
import { ownerWhere, StormNotFoundError, type Db, type Owner } from "./resolver";

/**
 * M74-T5a: a data item (docs/glossary.md; an entity in the code): one saved record of an App's data type, by the type's
 * key. Its values (what pipelines wrote), the user's (mine) and its state, by acronyms here; how they are stored is this
 * resolver's alone (M74-T5b1: its type by id).
 */
export interface DataItem {
  id: string;
  appId: string;
  /** Its type's acronym. */
  type: string;
  key: string;
  value: Record<string, unknown>;
  mine: Record<string, unknown>;
  stage: string | null;
  /** State → when it first reached it. */
  stageDates: Record<string, string>;
  firstSeenAt: Date;
  lastSeenAt: Date;
  /** Missing from a complete save; back when it appears again. */
  removedAt: Date | null;
}

/** A type's data items: of an App, of one type. */
export interface DataItemScope {
  appId: string;
  type: string;
}

/** One data item by its signature: the App, its type and its key. */
export interface DataItemKey extends DataItemScope {
  key: string;
}

/** Which of a scope's data items: only these keys; there (false), removed (true) or either ("any", the default). */
export interface DataItemFilter {
  keys?: readonly string[];
  removed?: boolean | "any";
}

/** In what order: the newest first (first or last seen), or by key. */
export interface DataItemOrder {
  order?: "firstSeen" | "lastSeen" | "key";
  skip?: number;
  take?: number;
}

/** What a data item holds, as a write gives it. */
export interface DataItemValues {
  value?: Record<string, unknown>;
  mine?: Record<string, unknown>;
  stage?: string | null;
  stageDates?: Record<string, string>;
}

/** A new data item: its values, and when it was seen (default now). */
export interface NewDataItem extends DataItemValues {
  key: string;
  firstSeenAt?: Date;
  lastSeenAt?: Date;
  removedAt?: Date | null;
}

type Row = {
  dataEntityId: string;
  appId: string;
  type: { acronym: string };
  key: string;
  value: Prisma.JsonValue;
  mine: Prisma.JsonValue;
  stage: string | null;
  stageDates: Prisma.JsonValue;
  firstSeenAt: Date;
  lastSeenAt: Date;
  removedAt: Date | null;
};

/** Data items read at a time by `batches`: fewer when they are large (a batch's JSON at most BATCH_BYTES, or one item's). */
const BATCH = 500;
const BATCH_BYTES = 4_000_000;

/** A row with its type's acronym: how every read takes them. */
const WITH_TYPE = { type: { select: { acronym: true } } } as const;

const object = (json: Prisma.JsonValue): Record<string, unknown> => (json && typeof json === "object" && !Array.isArray(json) ? json : {});

function itemOf(row: Row): DataItem {
  return {
    id: row.dataEntityId,
    appId: row.appId,
    type: row.type.acronym,
    key: row.key,
    value: object(row.value),
    mine: object(row.mine),
    stage: row.stage,
    stageDates: object(row.stageDates) as Record<string, string>,
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
    removedAt: row.removedAt,
  };
}

/** M74-T5b1: a type's data items, by its id alone (`typeIdIn`), the owner's. */
function where(owner: Owner, typeId: string, filter: DataItemFilter = {}): Prisma.DataEntityWhereInput {
  const removed = filter.removed ?? "any";
  return {
    app: ownerWhere(owner),
    typeId,
    ...(filter.keys ? { key: { in: [...filter.keys] } } : {}),
    ...(removed === "any" ? {} : { removedAt: removed ? { not: null } : null }),
  };
}

/** The newest first, those seen at once (one save) by key: always the same order. */
function orderBy(order: DataItemOrder["order"]): Prisma.DataEntityOrderByWithRelationInput[] | undefined {
  if (order === "firstSeen") return [{ firstSeenAt: "desc" }, { key: "asc" }];
  if (order === "lastSeen") return [{ lastSeenAt: "desc" }, { key: "asc" }];
  if (order === "key") return [{ key: "asc" }];
  return undefined;
}

const json = (value: Record<string, unknown>) => value as Prisma.InputJsonObject;

function data(values: DataItemValues): Prisma.DataEntityUncheckedUpdateInput {
  return {
    ...(values.value === undefined ? {} : { value: json(values.value) }),
    ...(values.mine === undefined ? {} : { mine: json(values.mine) }),
    ...(values.stage === undefined ? {} : { stage: values.stage }),
    ...(values.stageDates === undefined ? {} : { stageDates: values.stageDates }),
  };
}

/** The App is the owner's: a write into another user's App is none. */
async function ownApp(db: Db, owner: Owner, appId: string): Promise<void> {
  if (!("userId" in owner)) return;
  if ((await db.app.count({ where: { appId, userId: owner.userId } })) === 0) throw new StormNotFoundError("App");
}

/** M74-T5b1: the id of a scope's type, to write into: one its App's current version doesn't have is none. */
async function typeIdOf(db: Db, scope: DataItemScope): Promise<string> {
  const typeId = await typeIdIn(db, scope.appId, scope.type);
  if (typeId === null) throw new StormNotFoundError("type");
  return typeId;
}

/**
 * M74-T5a, one way in for saved data: the only code that queries data items (the table DataEntities). Every call says
 * whose they are about; reads are within an App's type (or the whole of an App's, counted), writes by a data item's
 * id or its key in its type. M74-T5b stores them by the ids of their type, fields and states behind it.
 */
export const dataItems = {
  /** A scope's data items, filtered, in an order, a page of them. */
  async list(db: Db, owner: Owner, scope: DataItemScope, filter: DataItemFilter & DataItemOrder = {}): Promise<DataItem[]> {
    const typeId = await typeIdIn(db, scope.appId, scope.type);
    if (typeId === null) return [];
    const rows = await db.dataEntity.findMany({ where: where(owner, typeId, filter), orderBy: orderBy(filter.order), skip: filter.skip, take: filter.take, include: WITH_TYPE });
    return rows.map(itemOf);
  },

  /** How many of a scope's data items. */
  async count(db: Db, owner: Owner, scope: DataItemScope, filter: DataItemFilter = {}): Promise<number> {
    const typeId = await typeIdIn(db, scope.appId, scope.type);
    return typeId === null ? 0 : db.dataEntity.count({ where: where(owner, typeId, filter) });
  },

  /** How many each type of these Apps has. */
  async counts(db: Db, owner: Owner, appIds: readonly string[], filter: Pick<DataItemFilter, "removed"> = {}): Promise<{ appId: string; type: string; count: number }[]> {
    const removed = filter.removed ?? "any";
    const rows = await db.dataEntity.groupBy({
      by: ["appId", "typeId"],
      where: { app: ownerWhere(owner), appId: { in: [...appIds] }, ...(removed === "any" ? {} : { removedAt: removed ? { not: null } : null }) },
      _count: { _all: true },
    });
    const types = await db.appType.findMany({ where: { typeId: { in: rows.map((r) => r.typeId) } }, select: { typeId: true, acronym: true } });
    const acronym = new Map(types.map((t) => [t.typeId, t.acronym]));
    return rows.map((r) => ({ appId: r.appId, type: acronym.get(r.typeId) ?? "", count: r._count._all }));
  },

  /** The keys of a scope's data items: which of these keys are there. */
  async keys(db: Db, owner: Owner, scope: DataItemScope, filter: DataItemFilter = {}): Promise<string[]> {
    const typeId = await typeIdIn(db, scope.appId, scope.type);
    if (typeId === null) return [];
    return (await db.dataEntity.findMany({ where: where(owner, typeId, filter), select: { key: true } })).map((r) => r.key);
  },

  /** One by its key in its type; null: none. */
  async tryGet(db: Db, owner: Owner, item: DataItemKey): Promise<DataItem | null> {
    const typeId = await typeIdIn(db, item.appId, item.type);
    if (typeId === null) return null;
    const row = await db.dataEntity.findFirst({ where: { ...where(owner, typeId), key: item.key }, include: WITH_TYPE });
    return row ? itemOf(row) : null;
  },

  /** The one last seen of a scope's, not removed; null: none. */
  async latest(db: Db, owner: Owner, scope: DataItemScope): Promise<DataItem | null> {
    const typeId = await typeIdIn(db, scope.appId, scope.type);
    if (typeId === null) return null;
    const row = await db.dataEntity.findFirst({ where: where(owner, typeId, { removed: false }), orderBy: { lastSeenAt: "desc" }, include: WITH_TYPE });
    return row ? itemOf(row) : null;
  },

  /**
   * M72-T7e: a type's data items, removed ones too, a batch at a time, by key: each batch after the last key of the one
   * before, and only as many as fit in BATCH_BYTES (one larger than that by itself). All of them may take more memory
   * than the api has.
   */
  async *batches(db: Db, owner: Owner, scope: DataItemScope): AsyncIterable<DataItem[]> {
    const typeId = await typeIdIn(db, scope.appId, scope.type);
    if (typeId === null) return;
    for (let after: string | null = null; ; ) {
      const page: { id: string; key: string; bytes: number }[] = await db.$queryRaw`
        SELECT "dataEntityId"::text AS "id", "key", octet_length("value"::text) + octet_length("mine"::text) AS "bytes" FROM "DataEntities"
        WHERE "typeId" = ${typeId}::uuid AND (${after}::text IS NULL OR "key" > ${after}::text)
        ORDER BY "key" LIMIT ${BATCH}::int`;
      for (let from = 0; from < page.length; ) {
        let [to, bytes] = [from + 1, page[from].bytes];
        while (to < page.length && bytes + page[to].bytes <= BATCH_BYTES) bytes += page[to++].bytes;
        const rows = await db.dataEntity.findMany({
          where: { app: ownerWhere(owner), appId: scope.appId, dataEntityId: { in: page.slice(from, to).map((row) => row.id) } },
          orderBy: { key: "asc" },
          include: WITH_TYPE,
        });
        yield rows.map(itemOf);
        from = to;
      }
      if (page.length < BATCH) return;
      after = page[page.length - 1].key;
    }
  },

  /** Every data item of the owner's (anyone's: every one), in the order of their ids, `take` after `after`: for the secrets' checks. */
  async inIdOrder(db: Db, owner: Owner, page: { after?: string; take?: number } = {}): Promise<DataItem[]> {
    const rows = await db.dataEntity.findMany({
      where: { app: ownerWhere(owner), ...(page.after ? { dataEntityId: { gt: page.after } } : {}) },
      orderBy: { dataEntityId: "asc" },
      take: page.take,
      include: WITH_TYPE,
    });
    return rows.map(itemOf);
  },

  /**
   * In a transaction, before they are read: the data items of these types of an App (only these `keys`, when given),
   * locked in one order (by id), so two never wait for each other. Only their number comes back: they may be many.
   */
  async lock(db: Db, owner: Owner, appId: string, types: readonly string[], keys?: readonly string[]): Promise<void> {
    const userId = "userId" in owner ? owner.userId : null;
    const typeIds = await typeIdsIn(db, appId, types);
    if (typeIds.length === 0) return;
    await (keys
      ? db.$queryRaw`WITH held AS MATERIALIZED (
          SELECT 1 FROM "DataEntities" WHERE "typeId" = ANY(${typeIds}::uuid[]) AND "key" = ANY(${[...keys]})
            AND (${userId}::uuid IS NULL OR "appId" IN (SELECT "appId" FROM "Apps" WHERE "userId" = ${userId}::uuid)) ORDER BY "dataEntityId" FOR UPDATE
        ) SELECT count(*)::int FROM held`
      : db.$queryRaw`WITH held AS MATERIALIZED (
          SELECT 1 FROM "DataEntities" WHERE "typeId" = ANY(${typeIds}::uuid[])
            AND (${userId}::uuid IS NULL OR "appId" IN (SELECT "appId" FROM "Apps" WHERE "userId" = ${userId}::uuid)) ORDER BY "dataEntityId" FOR UPDATE
        ) SELECT count(*)::int FROM held`);
  },

  /** A new data item of a type. */
  async create(db: Db, owner: Owner, scope: DataItemScope, item: NewDataItem): Promise<DataItem> {
    await ownApp(db, owner, scope.appId);
    return itemOf(await db.dataEntity.create({ data: newRow(scope.appId, await typeIdOf(db, scope), item), include: WITH_TYPE }));
  },

  /** New data items of a type, all at once. */
  async createMany(db: Db, owner: Owner, scope: DataItemScope, items: readonly NewDataItem[]): Promise<number> {
    await ownApp(db, owner, scope.appId);
    const typeId = await typeIdOf(db, scope);
    return (await db.dataEntity.createMany({ data: items.map((item) => newRow(scope.appId, typeId, item)) })).count;
  },

  /**
   * data.save's write of each item: a new one seen now, or one there (removed or not) with what it gave, seen now and
   * there again. Its user's values (mine) and when it was first seen stay.
   */
  async save(db: Db, owner: Owner, scope: DataItemScope, writes: readonly { key: string; value: Record<string, unknown>; stage: string | null; stageDates: Record<string, string> }[], at: Date): Promise<void> {
    await ownApp(db, owner, scope.appId);
    const typeId = await typeIdOf(db, scope);
    for (const { key, value, stage, stageDates } of writes) {
      await db.dataEntity.upsert({
        where: { typeId_key: { typeId, key } },
        create: { appId: scope.appId, typeId, key, value: json(value), stage, stageDates, firstSeenAt: at, lastSeenAt: at },
        update: { value: json(value), stage, stageDates, lastSeenAt: at, removedAt: null },
      });
    }
  },

  /** What a data item holds, changed: by its id. */
  async update(db: Db, owner: Owner, id: string, values: DataItemValues): Promise<void> {
    await db.dataEntity.update({ where: { dataEntityId: id, app: ownerWhere(owner) }, data: data(values) });
  },

  /** Its values and mine changed only if they are still `was` (nobody changed it since it was read); whether it was. */
  async updateIf(db: Db, owner: Owner, id: string, was: Required<Pick<DataItemValues, "value" | "mine">>, values: DataItemValues): Promise<boolean> {
    const { count } = await db.dataEntity.updateMany({
      where: { dataEntityId: id, app: ownerWhere(owner), value: { equals: json(was.value) }, mine: { equals: json(was.mine) } },
      data: data(values),
    });
    return count === 1;
  },

  /** These data items, by their ids, no longer in their source since `at`. */
  async markRemoved(db: Db, owner: Owner, ids: readonly string[], at: Date): Promise<void> {
    await db.dataEntity.updateMany({ where: { app: ownerWhere(owner), dataEntityId: { in: [...ids] } }, data: { removedAt: at } });
  },

  /** A data item gone, by its id. */
  async delete(db: Db, owner: Owner, id: string): Promise<void> {
    await db.dataEntity.delete({ where: { dataEntityId: id, app: ownerWhere(owner) } });
  },

  /** Every data item of a type gone. */
  async deleteAll(db: Db, owner: Owner, scope: DataItemScope): Promise<number> {
    const typeId = await typeIdIn(db, scope.appId, scope.type);
    return typeId === null ? 0 : (await db.dataEntity.deleteMany({ where: where(owner, typeId) })).count;
  },
};

function newRow(appId: string, typeId: string, item: NewDataItem): Prisma.DataEntityCreateManyInput {
  return {
    appId,
    typeId,
    key: item.key,
    value: json(item.value ?? {}),
    ...(item.mine === undefined ? {} : { mine: json(item.mine) }),
    ...(item.stage === undefined ? {} : { stage: item.stage }),
    ...(item.stageDates === undefined ? {} : { stageDates: item.stageDates }),
    ...(item.firstSeenAt === undefined ? {} : { firstSeenAt: item.firstSeenAt }),
    ...(item.lastSeenAt === undefined ? {} : { lastSeenAt: item.lastSeenAt }),
    ...(item.removedAt === undefined ? {} : { removedAt: item.removedAt }),
  };
}
