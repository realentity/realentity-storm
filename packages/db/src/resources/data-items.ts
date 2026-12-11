import { fromStored, renamedKeys, toStored } from "@realentity/storm-shared";
import { type Prisma } from "../generated/prisma/client";
import { ownerWhere, StormNotFoundError, type Db, type Owner } from "./resolver";

/**
 * M74-T5a: a data item (docs/glossary.md; an entity in the code): one saved record of an App's data type, by the type's
 * key. Its values (what pipelines wrote), the user's (mine) and its state, by acronyms here; how they are stored is this
 * resolver's alone (M74-T5b1: its type by id; M74-T5b2: its values by their fields' ids, its stage by its states').
 */
export interface DataItem {
  id: string;
  appId: string;
  /** Its type: its id, and its acronym (to show, and to find its definition in the App's text). */
  typeId: string;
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

/**
 * A type's data items: of one type, by its id (M74-T5b1: the caller takes it once, from `appTypes.ids`, so a type is
 * never taken for another of the same acronym).
 */
export interface DataItemScope {
  typeId: string;
}

/** One data item by its signature: its type and its key. */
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
  typeId: string;
  type: { acronym: string };
  key: string;
  value: Prisma.JsonValue;
  extra: Prisma.JsonValue;
  mine: Prisma.JsonValue;
  mineExtra: Prisma.JsonValue;
  stageId: string | null;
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

/** Stage dates in the order they were reached; reached at once, by state. */
function inOrderReached(dates: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(dates).sort(([a, at], [b, bt]) => at.localeCompare(bt) || a.localeCompare(b)));
}

/** M74-T5b2: a type's fields and states, both ways: how its data items' values and stages are stored, and read back. */
interface TypeParts {
  fieldIds: Map<string, string>;
  fieldPaths: Map<string, string>;
  stateIds: Map<string, string>;
  stateNames: Map<string, string>;
}

/** The fields and states of these types, each type's. */
async function partsOf(db: Db, typeIds: readonly string[]): Promise<Map<string, TypeParts>> {
  const ids = [...new Set(typeIds)];
  const parts = new Map(ids.map((id): [string, TypeParts] => [id, { fieldIds: new Map(), fieldPaths: new Map(), stateIds: new Map(), stateNames: new Map() }]));
  for (const f of await db.appField.findMany({ where: { typeId: { in: ids } }, select: { typeId: true, fieldId: true, acronym: true } })) {
    parts.get(f.typeId)?.fieldIds.set(f.acronym, f.fieldId);
    parts.get(f.typeId)?.fieldPaths.set(f.fieldId, f.acronym);
  }
  for (const s of await db.appState.findMany({ where: { typeId: { in: ids } }, select: { typeId: true, stateId: true, acronym: true } })) {
    parts.get(s.typeId)?.stateIds.set(s.acronym, s.stateId);
    parts.get(s.typeId)?.stateNames.set(s.stateId, s.acronym);
  }
  return parts;
}

const partsOfType = async (db: Db, typeId: string): Promise<TypeParts> => (await partsOf(db, [typeId])).get(typeId)!;

/** Data items of any types, each read with its own type's parts. */
async function itemsOf(db: Db, rows: readonly Row[]): Promise<DataItem[]> {
  const parts = await partsOf(db, rows.map((r) => r.typeId));
  return rows.map((row) => itemOf(row, parts.get(row.typeId)!));
}

function itemOf(row: Row, parts: TypeParts): DataItem {
  return {
    id: row.dataEntityId,
    appId: row.appId,
    typeId: row.typeId,
    type: row.type.acronym,
    key: row.key,
    value: fromStored({ byId: object(row.value), extra: object(row.extra) }, parts.fieldPaths),
    mine: fromStored({ byId: object(row.mine), extra: object(row.mineExtra) }, parts.fieldPaths),
    stage: row.stageId === null ? null : (parts.stateNames.get(row.stageId) ?? null),
    // A date of a state removed since isn't read: a state removed is gone for good. In the order they were reached
    // (as stored, by ids, their order is the database's).
    stageDates: inOrderReached(renamedKeys(object(row.stageDates) as Record<string, string>, parts.stateNames)),
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
    removedAt: row.removedAt,
  };
}

/** M74-T5b1: a type's data items, by its id alone, the owner's. */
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

/** A state's id; a state the type doesn't have is none: a write never keeps one. */
function stateIdOf(parts: TypeParts, state: string): string {
  const id = parts.stateIds.get(state);
  if (id === undefined) throw new StormNotFoundError("state");
  return id;
}

/** What a write gives, as stored: values by their fields' ids, the rest as it came; states by their ids. */
function data(values: DataItemValues, parts: TypeParts): Prisma.DataEntityUncheckedUpdateInput {
  const value = values.value === undefined ? undefined : toStored(values.value, parts.fieldIds);
  const mine = values.mine === undefined ? undefined : toStored(values.mine, parts.fieldIds);
  return {
    ...(value ? { value: json(value.byId), extra: json(value.extra) } : {}),
    ...(mine ? { mine: json(mine.byId), mineExtra: json(mine.extra) } : {}),
    ...(values.stage === undefined ? {} : { stageId: values.stage === null ? null : stateIdOf(parts, values.stage) }),
    ...(values.stageDates === undefined
      ? {}
      : { stageDates: Object.fromEntries(Object.entries(values.stageDates).map(([state, at]) => [stateIdOf(parts, state), at])) }),
  };
}

/** The type of a data item of the owner's, by its id; none: StormNotFoundError. */
async function typeOfItem(db: Db, owner: Owner, id: string): Promise<string> {
  const row = await db.dataEntity.findFirst({ where: { dataEntityId: id, app: ownerWhere(owner) }, select: { typeId: true } });
  if (!row) throw new StormNotFoundError("data item");
  return row.typeId;
}

/** The type written into is the owner's (in one of their Apps): its App; another user's, or none, is none. */
async function ownType(db: Db, owner: Owner, typeId: string): Promise<string> {
  const type = await db.appType.findFirst({ where: { typeId, app: ownerWhere(owner) }, select: { appId: true } });
  if (!type) throw new StormNotFoundError("type");
  return type.appId;
}

/**
 * M74-T5a, one way in for saved data: the only code that queries data items (the table DataEntities). Every call says
 * whose they are about; reads are within an App's type (or the whole of an App's, counted), writes by a data item's
 * id or its key in its type. M74-T5b stores them by the ids of their type, fields and states behind it.
 */
export const dataItems = {
  /** A scope's data items, filtered, in an order, a page of them. */
  async list(db: Db, owner: Owner, scope: DataItemScope, filter: DataItemFilter & DataItemOrder = {}): Promise<DataItem[]> {
    const rows = await db.dataEntity.findMany({ where: where(owner, scope.typeId, filter), orderBy: orderBy(filter.order), skip: filter.skip, take: filter.take, include: WITH_TYPE });
    const parts = await partsOfType(db, scope.typeId);
    return rows.map((row) => itemOf(row, parts));
  },

  /** How many of a scope's data items. */
  async count(db: Db, owner: Owner, scope: DataItemScope, filter: DataItemFilter = {}): Promise<number> {
    return db.dataEntity.count({ where: where(owner, scope.typeId, filter) });
  },

  /** How many each type of these Apps has. */
  async counts(
    db: Db,
    owner: Owner,
    appIds: readonly string[],
    filter: Pick<DataItemFilter, "removed"> = {},
  ): Promise<{ appId: string; typeId: string; type: string; count: number }[]> {
    const removed = filter.removed ?? "any";
    const rows = await db.dataEntity.groupBy({
      by: ["appId", "typeId"],
      where: { app: ownerWhere(owner), appId: { in: [...appIds] }, ...(removed === "any" ? {} : { removedAt: removed ? { not: null } : null }) },
      _count: { _all: true },
    });
    const types = await db.appType.findMany({ where: { typeId: { in: rows.map((r) => r.typeId) } }, select: { typeId: true, acronym: true } });
    const acronym = new Map(types.map((t) => [t.typeId, t.acronym]));
    return rows.map((r) => ({ appId: r.appId, typeId: r.typeId, type: acronym.get(r.typeId) ?? "", count: r._count._all }));
  },

  /** The keys of a scope's data items: which of these keys are there. */
  async keys(db: Db, owner: Owner, scope: DataItemScope, filter: DataItemFilter = {}): Promise<string[]> {
    return (await db.dataEntity.findMany({ where: where(owner, scope.typeId, filter), select: { key: true } })).map((r) => r.key);
  },

  /** One by its key in its type; null: none. */
  async tryGet(db: Db, owner: Owner, item: DataItemKey): Promise<DataItem | null> {
    const row = await db.dataEntity.findFirst({ where: { ...where(owner, item.typeId), key: item.key }, include: WITH_TYPE });
    return row ? itemOf(row, await partsOfType(db, item.typeId)) : null;
  },

  /** The one last seen of a scope's, not removed; null: none. */
  async latest(db: Db, owner: Owner, scope: DataItemScope): Promise<DataItem | null> {
    const row = await db.dataEntity.findFirst({ where: where(owner, scope.typeId, { removed: false }), orderBy: { lastSeenAt: "desc" }, include: WITH_TYPE });
    return row ? itemOf(row, await partsOfType(db, scope.typeId)) : null;
  },

  /**
   * M72-T7e: a type's data items, removed ones too, a batch at a time, by key: each batch after the last key of the one
   * before, and only as many as fit in BATCH_BYTES (one larger than that by itself). All of them may take more memory
   * than the api has.
   */
  async *batches(db: Db, owner: Owner, scope: DataItemScope): AsyncIterable<DataItem[]> {
    const typeId = scope.typeId;
    const parts = await partsOfType(db, typeId);
    for (let after: string | null = null; ; ) {
      const page: { id: string; key: string; bytes: number }[] = await db.$queryRaw`
        SELECT "dataEntityId"::text AS "id", "key", octet_length("value"::text) + octet_length("extra"::text) + octet_length("mine"::text) + octet_length("mineExtra"::text) AS "bytes" FROM "DataEntities"
        WHERE "typeId" = ${typeId}::uuid AND (${after}::text IS NULL OR "key" > ${after}::text)
        ORDER BY "key" LIMIT ${BATCH}::int`;
      for (let from = 0; from < page.length; ) {
        let [to, bytes] = [from + 1, page[from].bytes];
        while (to < page.length && bytes + page[to].bytes <= BATCH_BYTES) bytes += page[to++].bytes;
        const rows = await db.dataEntity.findMany({
          where: { app: ownerWhere(owner), dataEntityId: { in: page.slice(from, to).map((row) => row.id) } },
          orderBy: { key: "asc" },
          include: WITH_TYPE,
        });
        yield rows.map((row) => itemOf(row, parts));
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
    return itemsOf(db, rows);
  },

  /**
   * In a transaction, before they are read: the data items of these types (by their ids; only these `keys`, when
   * given), locked in one order (by id), so two never wait for each other. Only their number comes back: they may be many.
   */
  async lock(db: Db, owner: Owner, typeIds: readonly string[], keys?: readonly string[]): Promise<void> {
    const userId = "userId" in owner ? owner.userId : null;
    if (typeIds.length === 0) return;
    await (keys
      ? db.$queryRaw`WITH held AS MATERIALIZED (
          SELECT 1 FROM "DataEntities" WHERE "typeId" = ANY(${[...typeIds]}::uuid[]) AND "key" = ANY(${[...keys]})
            AND (${userId}::uuid IS NULL OR "appId" IN (SELECT "appId" FROM "Apps" WHERE "userId" = ${userId}::uuid)) ORDER BY "dataEntityId" FOR UPDATE
        ) SELECT count(*)::int FROM held`
      : db.$queryRaw`WITH held AS MATERIALIZED (
          SELECT 1 FROM "DataEntities" WHERE "typeId" = ANY(${[...typeIds]}::uuid[])
            AND (${userId}::uuid IS NULL OR "appId" IN (SELECT "appId" FROM "Apps" WHERE "userId" = ${userId}::uuid)) ORDER BY "dataEntityId" FOR UPDATE
        ) SELECT count(*)::int FROM held`);
  },

  /** A new data item of a type. */
  async create(db: Db, owner: Owner, scope: DataItemScope, item: NewDataItem): Promise<DataItem> {
    const appId = await ownType(db, owner, scope.typeId);
    const parts = await partsOfType(db, scope.typeId);
    return itemOf(await db.dataEntity.create({ data: newRow(appId, scope.typeId, item, parts), include: WITH_TYPE }), parts);
  },

  /** New data items of a type, all at once. */
  async createMany(db: Db, owner: Owner, scope: DataItemScope, items: readonly NewDataItem[]): Promise<number> {
    const appId = await ownType(db, owner, scope.typeId);
    const parts = await partsOfType(db, scope.typeId);
    return (await db.dataEntity.createMany({ data: items.map((item) => newRow(appId, scope.typeId, item, parts)) })).count;
  },

  /**
   * data.save's write of each item: a new one seen now, or one there (removed or not) with what it gave, seen now and
   * there again. Its user's values (mine) and when it was first seen stay.
   */
  async save(db: Db, owner: Owner, scope: DataItemScope, writes: readonly { key: string; value: Record<string, unknown>; stage: string | null; stageDates: Record<string, string> }[], at: Date): Promise<void> {
    const [appId, typeId] = [await ownType(db, owner, scope.typeId), scope.typeId];
    const parts = await partsOfType(db, typeId);
    for (const { key, value, stage, stageDates } of writes) {
      const stored = data({ value, stage, stageDates }, parts) as Prisma.DataEntityUncheckedCreateInput;
      await db.dataEntity.upsert({
        where: { typeId_key: { typeId, key } },
        create: { ...stored, appId, typeId, key, firstSeenAt: at, lastSeenAt: at },
        update: { ...stored, lastSeenAt: at, removedAt: null },
      });
    }
  },

  /** What a data item holds, changed: by its id. */
  async update(db: Db, owner: Owner, id: string, values: DataItemValues): Promise<void> {
    const parts = await partsOfType(db, await typeOfItem(db, owner, id));
    await db.dataEntity.update({ where: { dataEntityId: id, app: ownerWhere(owner) }, data: data(values, parts) });
  },

  /** Its values and mine changed only if they are still `was` (nobody changed it since it was read); whether it was. */
  async updateIf(db: Db, owner: Owner, id: string, was: Required<Pick<DataItemValues, "value" | "mine">>, values: DataItemValues): Promise<boolean> {
    const row = await db.dataEntity.findFirst({ where: { dataEntityId: id, app: ownerWhere(owner) }, select: { typeId: true } });
    if (!row) return false;
    const parts = await partsOfType(db, row.typeId);
    // As it is stored: what was read, stored again (exactly what it was stored as).
    const [value, mine] = [toStored(was.value, parts.fieldIds), toStored(was.mine, parts.fieldIds)];
    const { count } = await db.dataEntity.updateMany({
      where: {
        dataEntityId: id,
        app: ownerWhere(owner),
        value: { equals: json(value.byId) },
        extra: { equals: json(value.extra) },
        mine: { equals: json(mine.byId) },
        mineExtra: { equals: json(mine.extra) },
      },
      data: data(values, parts),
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
    return (await db.dataEntity.deleteMany({ where: where(owner, scope.typeId) })).count;
  },
};

function newRow(appId: string, typeId: string, item: NewDataItem, parts: TypeParts): Prisma.DataEntityCreateManyInput {
  return {
    ...(data({ value: item.value ?? {}, mine: item.mine, stage: item.stage, stageDates: item.stageDates }, parts) as Prisma.DataEntityCreateManyInput),
    appId,
    typeId,
    key: item.key,
    ...(item.firstSeenAt === undefined ? {} : { firstSeenAt: item.firstSeenAt }),
    ...(item.lastSeenAt === undefined ? {} : { lastSeenAt: item.lastSeenAt }),
    ...(item.removedAt === undefined ? {} : { removedAt: item.removedAt }),
  };
}
