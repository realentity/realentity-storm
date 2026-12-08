import { type Prisma, type PrismaClient } from "@realentity/storm-db";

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

/** A field's place, as a file is recorded at it: its type's id and its own (M74-T5b1: callers pass ids). */
export async function placeOf(db: Db, appId: string, type: string, field: string): Promise<{ typeId: string; fieldId: string }> {
  return { typeId: await typeIdOf(db, appId, type), fieldId: await fieldIdOf(db, appId, type, field) };
}
