import { ANY_OWNER, appTypes, dataItems, type DataItem, type DataItemValues, type NewDataItem, type Prisma, type PrismaClient } from "@realentity/storm-db";
import { appParts, fromStored, readAppSource, renamedKeys, toStored, type AppDefinition, type HeldTypeIds } from "@realentity/storm-shared";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * M74-T5b1: data items, files and uses refer to their data type (a file to its field too) by id. A test that writes
 * them itself takes the id here: its App's type by acronym, made when the App has none yet (an App a test made itself,
 * not saved through Storm, which keeps them).
 */
export async function typeIdOf(db: Db, appId: string, type: string): Promise<string> {
  const where = { appId_acronym: { appId, acronym: type } };
  const found = await db.appType.findUnique({ where, select: { typeId: true } });
  if (found) return found.typeId;
  try {
    return (await db.appType.create({ data: { appId, acronym: type, title: type }, select: { typeId: true } })).typeId;
  } catch {
    // Made meanwhile, by another write of the same test.
    return (await db.appType.findUniqueOrThrow({ where, select: { typeId: true } })).typeId;
  }
}

/** A field of an App's type by acronym, its id; made when the type has none yet. */
export async function fieldIdOf(db: Db, appId: string, type: string, field: string): Promise<string> {
  const typeId = await typeIdOf(db, appId, type);
  const where = { typeId_acronym: { typeId, acronym: field } };
  const found = await db.appField.findUnique({ where, select: { fieldId: true } });
  if (found) return found.fieldId;
  try {
    return (await db.appField.create({ data: { typeId, acronym: field, title: field }, select: { fieldId: true } })).fieldId;
  } catch {
    return (await db.appField.findUniqueOrThrow({ where, select: { fieldId: true } })).fieldId;
  }
}

/** A data item by its App, its type's acronym and its key: its unique key in the table. */
export async function itemKey(db: Db, appId: string, type: string, key: string): Promise<Prisma.DataEntityWhereUniqueInput> {
  return { typeId_key: { typeId: await typeIdOf(db, appId, type), key } };
}

/**
 * M77-T4: an App saved from its YAML, its types kept: for a pipeline of a test that saves into its type (data.save's
 * collections are retired). Its definition, to compile the pipeline against (`createVersion`'s `context.app`).
 */
export async function appWithTypes(db: PrismaClient, userId: string, source: string): Promise<AppDefinition> {
  const definition = readAppSource(source);
  const app = await db.app.create({ data: { userId, name: definition.title, acronym: definition.acronym! } });
  const version = await db.appVersion.create({ data: { appId: app.appId, version: 1, definition: definition as never, source } });
  await db.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
  await keepTypes(db, app.appId);
  return definition;
}

/**
 * An App's types, fields and states as its current version has them, kept as an App's save keeps them: for a test that
 * writes an App's versions itself. A version that doesn't read keeps none. A type the version no longer has, but whose
 * data items are still there, stays with what it had: a save through Storm would have been refused (M72-T7e); a test
 * writes such a version to see what the worker does with data of a type that is gone.
 */
export async function keepTypes(db: Db, appId: string): Promise<void> {
  const { currentVersionId } = await db.app.findUniqueOrThrow({ where: { appId }, select: { currentVersionId: true } });
  if (!currentVersionId) return;
  const { source } = await db.appVersion.findUniqueOrThrow({ where: { appVersionId: currentVersionId }, select: { source: true } });
  let definition: AppDefinition;
  try {
    definition = readAppSource(source);
  } catch {
    return;
  }
  const parts = appParts(definition);
  const held = await db.appType.findMany({
    where: { appId, acronym: { notIn: parts.map((p) => p.acronym) }, items: { some: {} } },
    select: { acronym: true, title: true, fields: { select: { acronym: true, title: true } }, states: { select: { acronym: true, title: true } } },
  });
  await appTypes.keep(db, ANY_OWNER, { kind: "app", id: appId }, [...parts, ...held]);
}

/**
 * M74-T5c: the App's types among `named`, each with its id and its fields' and states' ids, as it keeps them now: what a
 * pipeline's version saved now holds (`DefinitionRefs.types`).
 */
export async function heldTypes(db: Db, appId: string, named: readonly string[]): Promise<Record<string, HeldTypeIds>> {
  const kept = await appTypes.list(db, ANY_OWNER, { kind: "app", id: appId });
  return Object.fromEntries(
    kept
      .filter((t) => named.includes(t.acronym))
      .map((t) => [t.acronym, { id: t.id, fields: Object.fromEntries(t.fields.map((f) => [f.acronym, f.id])), states: Object.fromEntries(t.states.map((s) => [s.acronym, s.id])) }]),
  );
}

/** A field's place, as a file is recorded at it: its type's id and its own (M74-T5b1: callers pass ids). */
export async function placeOf(db: Db, appId: string, type: string, field: string): Promise<{ typeId: string; fieldId: string }> {
  return { typeId: await typeIdOf(db, appId, type), fieldId: await fieldIdOf(db, appId, type, field) };
}

/** A state of an App's type by acronym, its id; made when the type has none yet (M74-T5b2: stages are stored by id). */
export async function stateIdOf(db: Db, appId: string, type: string, state: string): Promise<string> {
  const typeId = await typeIdOf(db, appId, type);
  const where = { typeId_acronym: { typeId, acronym: state } };
  const found = await db.appState.findUnique({ where, select: { stateId: true } });
  if (found) return found.stateId;
  try {
    return (await db.appState.create({ data: { typeId, acronym: state, title: state }, select: { stateId: true } })).stateId;
  } catch {
    return (await db.appState.findUniqueOrThrow({ where, select: { stateId: true } })).stateId;
  }
}

/** The states an item names (its stage and those it has dates of), made where its type hasn't them yet. */
async function keepStates(db: Db, appId: string, type: string, item: Pick<DataItemValues, "stage" | "stageDates">): Promise<void> {
  for (const state of [item.stage, ...Object.keys(item.stageDates ?? {})]) if (state) await stateIdOf(db, appId, type, state);
}

/**
 * M74-T5b2: a data item written as a test means it, by acronyms, through the data items' resolver (which stores it by
 * its fields' and states' ids): its type, and the states it names, made where the App hasn't them.
 */
export async function saveItem(db: Db, appId: string, type: string, item: NewDataItem): Promise<DataItem> {
  await keepStates(db, appId, type, item);
  return dataItems.create(db, ANY_OWNER, { typeId: await typeIdOf(db, appId, type) }, item);
}

/** Several data items of a type, as `saveItem`. */
export async function saveItems(db: Db, appId: string, type: string, items: readonly NewDataItem[]): Promise<void> {
  for (const item of items) await keepStates(db, appId, type, item);
  await dataItems.createMany(db, ANY_OWNER, { typeId: await typeIdOf(db, appId, type) }, items);
}

/** A data item by its App, type and key, as read through the resolver (by acronyms); null: none. */
export async function tryReadItem(db: Db, appId: string, type: string, key: string): Promise<DataItem | null> {
  return dataItems.tryGet(db, ANY_OWNER, { typeId: await typeIdOf(db, appId, type), key });
}

/** A data item by its App, type and key, as read through the resolver; none: an error. */
export async function readItem(db: Db, appId: string, type: string, key: string): Promise<DataItem> {
  const item = await tryReadItem(db, appId, type, key);
  if (!item) throw new Error(`no ${type} ${key}`);
  return item;
}

/** A type's data items, as read through the resolver, by key unless an order is given. */
export async function readItems(db: Db, appId: string, type: string, filter: Parameters<typeof dataItems.list>[3] = {}): Promise<DataItem[]> {
  return dataItems.list(db, ANY_OWNER, { typeId: await typeIdOf(db, appId, type) }, { order: "key", ...filter });
}

/** What a data item holds, changed through the resolver (by acronyms); the states it names made where missing. */
export async function updateItem(db: Db, appId: string, type: string, key: string, values: DataItemValues): Promise<void> {
  await keepStates(db, appId, type, values);
  await dataItems.update(db, ANY_OWNER, (await readItem(db, appId, type, key)).id, values);
}
/**
 * A data item's values as stored (M74-T5b2: by its fields' and states' ids, the rest as it came), for a test that
 * writes rows itself (with ids of its own): the states it names made where its type hasn't them.
 */
export async function storedOf(
  db: Db,
  appId: string,
  type: string,
  item: { value?: Record<string, unknown>; mine?: Record<string, unknown>; stage?: string | null; stageDates?: Record<string, string> },
): Promise<{ typeId: string; value: Prisma.InputJsonObject; extra: Prisma.InputJsonObject; mine: Prisma.InputJsonObject; mineExtra: Prisma.InputJsonObject; stageId: string | null; stageDates: Prisma.InputJsonObject }> {
  const typeId = await typeIdOf(db, appId, type);
  const fields = new Map((await db.appField.findMany({ where: { typeId }, select: { acronym: true, fieldId: true } })).map((f) => [f.acronym, f.fieldId]));
  const [value, mine] = [toStored(item.value ?? {}, fields), toStored(item.mine ?? {}, fields)];
  const stageDates: Record<string, string> = {};
  for (const [state, at] of Object.entries(item.stageDates ?? {})) stageDates[await stateIdOf(db, appId, type, state)] = at;
  return {
    typeId,
    value: value.byId as Prisma.InputJsonObject,
    extra: value.extra as Prisma.InputJsonObject,
    mine: mine.byId as Prisma.InputJsonObject,
    mineExtra: mine.extra as Prisma.InputJsonObject,
    stageId: item.stage ? await stateIdOf(db, appId, type, item.stage) : null,
    stageDates,
  };
}

/** A data item's row written as stored (`storedOf`); its row, read back by acronyms. */
export async function saveRow(db: Db, appId: string, type: string, item: NewDataItem & { dataEntityId?: string }): Promise<ReadRow> {
  const { value, mine, stage, stageDates, ...rest } = item;
  return readBack(db, await db.dataEntity.create({ data: { ...rest, appId, ...(await storedOf(db, appId, type, { value, mine, stage, stageDates })) } }));
}

/** A data item's row as a test writes or reads it: its values, the user's, its stage and dates by acronyms (M74-T5b2). */
export interface ItemRowData {
  appId: string;
  typeId: string;
  key: string;
  value?: unknown;
  mine?: unknown;
  stage?: string | null;
  stageDates?: unknown;
  dataEntityId?: string;
  firstSeenAt?: Date;
  lastSeenAt?: Date;
  removedAt?: Date | null;
}

/** A data item's row read by acronyms: as the table has it, its values, stage and dates as written (M74-T5b2). */
export interface ReadRow {
  dataEntityId: string;
  appId: string;
  typeId: string;
  key: string;
  value: Record<string, unknown>;
  mine: Record<string, unknown>;
  stage: string | null;
  stageDates: Record<string, string>;
  firstSeenAt: Date;
  lastSeenAt: Date;
  removedAt: Date | null;
}

type ValuesUpdate = { value?: unknown; mine?: unknown; stage?: string | null; stageDates?: unknown; firstSeenAt?: Date; lastSeenAt?: Date; removedAt?: Date | null };

const asRecord = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** A type's App and acronym, by its id. */
async function typeById(db: Db, typeId: string): Promise<{ appId: string; acronym: string }> {
  return db.appType.findUniqueOrThrow({ where: { typeId }, select: { appId: true, acronym: true } });
}

/** What a write by acronyms gives, as stored (only what it gives). */
async function storedUpdate(db: Db, typeId: string, data: ValuesUpdate): Promise<Prisma.DataEntityUncheckedUpdateInput> {
  const { value, mine, stage, stageDates, ...rest } = data;
  const { appId, acronym } = await typeById(db, typeId);
  const stored = await storedOf(db, appId, acronym, { value: asRecord(value), mine: asRecord(mine), stage, stageDates: asRecord(stageDates) as Record<string, string> });
  return {
    ...rest,
    ...(value === undefined ? {} : { value: stored.value, extra: stored.extra }),
    ...(mine === undefined ? {} : { mine: stored.mine, mineExtra: stored.mineExtra }),
    ...(stage === undefined ? {} : { stageId: stored.stageId }),
    ...(stageDates === undefined ? {} : { stageDates: stored.stageDates }),
  };
}

/** A row as stored, read back by acronyms. */
async function readBack(db: Db, row: Prisma.DataEntityGetPayload<object>): Promise<ReadRow> {
  const [fields, states] = [
    new Map((await db.appField.findMany({ where: { typeId: row.typeId }, select: { acronym: true, fieldId: true } })).map((f) => [f.fieldId, f.acronym])),
    new Map((await db.appState.findMany({ where: { typeId: row.typeId }, select: { acronym: true, stateId: true } })).map((s) => [s.stateId, s.acronym])),
  ];
  const { extra, mineExtra, stageId, ...rest } = row;
  return {
    ...rest,
    value: fromStored({ byId: asRecord(row.value), extra: asRecord(extra) }, fields),
    mine: fromStored({ byId: asRecord(row.mine), extra: asRecord(mineExtra) }, fields),
    stage: stageId === null ? null : (states.get(stageId) ?? null),
    stageDates: renamedKeys(asRecord(row.stageDates) as Record<string, string>, states),
  };
}

/** `dataEntity.create` by acronyms: the row written as stored, read back. */
export async function createRow(db: Db, args: { data: ItemRowData }): Promise<ReadRow> {
  const { typeId, appId, key, dataEntityId, ...values } = args.data;
  const data = { appId, typeId, key, ...(dataEntityId ? { dataEntityId } : {}), ...(await storedUpdate(db, typeId, values)) } as Prisma.DataEntityUncheckedCreateInput;
  return readBack(db, await db.dataEntity.create({ data }));
}

/** `dataEntity.createMany` by acronyms. */
export async function createRows(db: Db, args: { data: ItemRowData[] }): Promise<{ count: number }> {
  for (const data of args.data) await createRow(db, { data });
  return { count: args.data.length };
}

/** `dataEntity.update` by acronyms: what it gives written as stored. */
export async function updateRow(db: Db, args: { where: Prisma.DataEntityWhereUniqueInput; data: ValuesUpdate }): Promise<ReadRow> {
  const { typeId } = await db.dataEntity.findUniqueOrThrow({ where: args.where, select: { typeId: true } });
  return readBack(db, await db.dataEntity.update({ where: args.where, data: await storedUpdate(db, typeId, args.data) }));
}

/** `dataEntity.updateMany` by acronyms. */
export async function updateRows(db: Db, args: { where?: Prisma.DataEntityWhereInput; data: ValuesUpdate }): Promise<{ count: number }> {
  const rows = await db.dataEntity.findMany({ where: args.where, select: { dataEntityId: true } });
  for (const { dataEntityId } of rows) await updateRow(db, { where: { dataEntityId }, data: args.data });
  return { count: rows.length };
}

/** `dataEntity.findMany`, read back by acronyms (a `select` picks from what is read). */
export async function readRows(db: Db, args: Prisma.DataEntityFindManyArgs = {}): Promise<ReadRow[]> {
  const { select, include: _include, ...find } = args;
  const rows = await Promise.all((await db.dataEntity.findMany(find)).map((row) => readBack(db, row)));
  return select ? rows.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => (select as Record<string, unknown>)[k])) as unknown as ReadRow) : rows;
}

/** `dataEntity.findFirst`, read back by acronyms; null: none. */
export async function tryReadRow(db: Db, args: Prisma.DataEntityFindFirstArgs): Promise<ReadRow | null> {
  // A unique key (its type and key, as itemKey gives it) as a filter.
  const { typeId_key: unique, ...where } = (args.where ?? {}) as Prisma.DataEntityWhereInput & { typeId_key?: { typeId: string; key: string } };
  const row = await db.dataEntity.findFirst({ where: { ...where, ...(unique ?? {}) }, orderBy: args.orderBy });
  return row ? readBack(db, row) : null;
}

/** `dataEntity.findFirstOrThrow` (or findUniqueOrThrow), read back by acronyms. */
export async function readRow(db: Db, args: Prisma.DataEntityFindFirstArgs): Promise<ReadRow> {
  const row = await tryReadRow(db, args);
  if (!row) throw new Error("no such data item");
  return row;
}
