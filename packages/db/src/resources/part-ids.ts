import { type Db } from "./resolver";

/**
 * M74-T5b1: the one place the data resolvers (data items, files, uses) turn a type's or a field's acronym into its id:
 * a type by its acronym in its App, a field by its acronym in that type. Every query of theirs after that is by the
 * ids alone, so one type is never taken for another of the same acronym (in another App) or a field for another type's.
 * Null: the App's current version has no such type or field.
 */
export async function typeIdIn(db: Db, appId: string, type: string): Promise<string | null> {
  const found = await db.appType.findUnique({ where: { appId_acronym: { appId, acronym: type } }, select: { typeId: true } });
  return found?.typeId ?? null;
}

/** The ids of these types of an App, those it has. */
export async function typeIdsIn(db: Db, appId: string, types: readonly string[]): Promise<string[]> {
  return (await db.appType.findMany({ where: { appId, acronym: { in: [...types] } }, select: { typeId: true } })).map((t) => t.typeId);
}

/** A field's id, and its type's, by their acronyms. */
export async function fieldIdIn(db: Db, appId: string, type: string, field: string): Promise<{ typeId: string; fieldId: string } | null> {
  const typeId = await typeIdIn(db, appId, type);
  if (typeId === null) return null;
  const found = await db.appField.findUnique({ where: { typeId_acronym: { typeId, acronym: field } }, select: { fieldId: true } });
  return found ? { typeId, fieldId: found.fieldId } : null;
}
