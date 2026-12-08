import { ANY_OWNER, appTypes, type Prisma, type PrismaClient } from "@realentity/storm-db";
import { appParts, readAppSource, type AppDefinition } from "@realentity/storm-shared";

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

/** A field's place, as a file is recorded at it: its type's id and its own (M74-T5b1: callers pass ids). */
export async function placeOf(db: Db, appId: string, type: string, field: string): Promise<{ typeId: string; fieldId: string }> {
  return { typeId: await typeIdOf(db, appId, type), fieldId: await fieldIdOf(db, appId, type, field) };
}
