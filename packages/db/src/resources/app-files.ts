import { type Prisma } from "../generated/prisma/client";
import { ownerWhere, StormNotFoundError, type Db, type Owner } from "./resolver";

/** M74-T5a: a file kept for a field of an App's data type: its row (the bytes are on disk, under DOCUMENTS_DIR). */
export interface AppFileRow {
  appFileId: string;
  appId: string;
  /** Its type and field: their ids, and their acronyms (to show, and to find their definitions in the App's text). */
  typeId: string;
  fieldId: string;
  type: string;
  field: string;
  /** The data item it belongs to; null between the upload and the form's save (swept after a day). */
  key: string | null;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  /** Relative to DOCUMENTS_DIR. */
  path: string;
  /** An image's thumbnail (WebP), relative to DOCUMENTS_DIR. */
  thumbPath: string | null;
  dateCreated: Date;
}

/** A file as stored on disk, to record. */
export interface StoredAppFile {
  appFileId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  path: string;
  thumbPath: string | null;
}

/**
 * Where a file belongs: a field of a data type, by their ids (M74-T5b1: the caller takes them once, from
 * `appTypes.ids`), and the data item it is (null: no one's yet).
 */
export interface AppFilePlace {
  typeId: string;
  fieldId: string;
  key: string | null;
}

/** The field written into is of that type, of one of the owner's Apps: its App; else none. */
async function ownField(db: Db, owner: Owner, place: { typeId: string; fieldId: string }): Promise<string> {
  const field = await db.appField.findFirst({ where: { fieldId: place.fieldId, typeId: place.typeId, type: { app: ownerWhere(owner) } }, select: { type: { select: { appId: true } } } });
  if (!field) throw new StormNotFoundError("field");
  return field.type.appId;
}

const owned = (owner: Owner): Prisma.AppFileWhereInput => ({ app: ownerWhere(owner) });

/** M74-T5b1: stored by their type's and field's ids; read with their acronyms. */
const PLACE = { type: { select: { acronym: true } }, field: { select: { acronym: true } } } as const;

type Row = Omit<AppFileRow, "type" | "field"> & { type: { acronym: string }; field: { acronym: string } };

function rowOf({ type, field, ...row }: Row): AppFileRow {
  return { ...row, type: type.acronym, field: field.acronym };
}

/**
 * M74-T5a, one way in for an App's files: the only code that queries their rows (the table AppFiles). Every call says
 * whose they are about; a file is reached by its id (and, where it must be, the place it belongs), the rest within a
 * data item, a type or an App.
 */
export const appFiles = {
  /** A file of the owner's by its id; null: none. */
  async tryGet(db: Db, owner: Owner, appFileId: string): Promise<AppFileRow | null> {
    const row = await db.appFile.findFirst({ where: { appFileId, ...owned(owner) }, include: PLACE });
    return row ? rowOf(row) : null;
  },

  /** A file by its id, only where it is this field's (by its id); null: none. */
  async tryGetIn(db: Db, owner: Owner, appFileId: string, place: { fieldId: string }): Promise<AppFileRow | null> {
    const row = await db.appFile.findFirst({ where: { appFileId, fieldId: place.fieldId, ...owned(owner) }, include: PLACE });
    return row ? rowOf(row) : null;
  },

  /** A file by its id, only where it is a data item's of this App; null: none (an upload no one saved, another App's). */
  async tryGetAttached(db: Db, owner: Owner, appFileId: string, appId: string): Promise<AppFileRow | null> {
    const row = await db.appFile.findFirst({ where: { appFileId, appId, key: { not: null }, ...owned(owner) }, include: PLACE });
    return row ? rowOf(row) : null;
  },

  /** A stored file recorded where it belongs. */
  async record(db: Db, owner: Owner, place: AppFilePlace, stored: StoredAppFile): Promise<AppFileRow> {
    const appId = await ownField(db, owner, place);
    return rowOf(await db.appFile.create({ data: { ...stored, appId, typeId: place.typeId, fieldId: place.fieldId, key: place.key }, include: PLACE }));
  },

  /** A file no one's yet made the data item's of `key`: only while it is still no one's; whether it was. */
  async claim(db: Db, owner: Owner, appFileId: string, key: string): Promise<boolean> {
    const claimed =
      "userId" in owner
        ? await db.$executeRaw`UPDATE "AppFiles" SET "key" = ${key} WHERE "appFileId" = ${appFileId}::uuid AND "key" IS NULL
            AND "appId" IN (SELECT "appId" FROM "Apps" WHERE "userId" = ${owner.userId}::uuid)`
        : await db.$executeRaw`UPDATE "AppFiles" SET "key" = ${key} WHERE "appFileId" = ${appFileId}::uuid AND "key" IS NULL`;
    return claimed > 0;
  },

  /** A data item's files. */
  async ofItem(db: Db, owner: Owner, item: { typeId: string; key: string }): Promise<AppFileRow[]> {
    return (await db.appFile.findMany({ where: { typeId: item.typeId, key: item.key, ...owned(owner) }, include: PLACE })).map(rowOf);
  },

  /** The files of these data items of a type. */
  async ofItems(db: Db, owner: Owner, scope: { typeId: string }, keys: readonly string[]): Promise<AppFileRow[]> {
    return (await db.appFile.findMany({ where: { typeId: scope.typeId, key: { in: [...keys] }, ...owned(owner) }, include: PLACE })).map(rowOf);
  },

  /** A type's files that are a data item's (not those uploaded and not saved yet). */
  async ofType(db: Db, owner: Owner, scope: { typeId: string }): Promise<AppFileRow[]> {
    return (await db.appFile.findMany({ where: { typeId: scope.typeId, key: { not: null }, ...owned(owner) }, include: PLACE })).map(rowOf);
  },

  /** How many of a type's files are a data item's. */
  countOfType(db: Db, owner: Owner, scope: { typeId: string }): Promise<number> {
    return db.appFile.count({ where: { typeId: scope.typeId, key: { not: null }, ...owned(owner) } });
  },

  /** Where every file of an App is on disk. */
  ofApp(db: Db, owner: Owner, appId: string): Promise<Pick<AppFileRow, "path" | "thumbPath">[]> {
    return db.appFile.findMany({ where: { appId, ...owned(owner) }, select: { path: true, thumbPath: true } });
  },

  /** Which of these paths on disk (relative to DOCUMENTS_DIR) a file of the owner's is at, as itself or its thumbnail. */
  async known(db: Db, owner: Owner, paths: readonly string[]): Promise<Set<string>> {
    const rows = await db.appFile.findMany({
      where: { OR: [{ path: { in: [...paths] } }, { thumbPath: { in: [...paths] } }], ...owned(owner) },
      select: { path: true, thumbPath: true },
    });
    return new Set(rows.flatMap((r) => (r.thumbPath ? [r.path, r.thumbPath] : [r.path])));
  },

  /** These rows gone, by their ids; their files stay on disk. */
  async drop(db: Db, owner: Owner, appFileIds: readonly string[]): Promise<void> {
    for (let i = 0; i < appFileIds.length; i += 1000) {
      await db.appFile.deleteMany({ where: { appFileId: { in: appFileIds.slice(i, i + 1000) }, ...owned(owner) } });
    }
  },

  /**
   * Files recorded but never a data item's, recorded before `before`: gone, only those still no one's as they go (one
   * a save is claiming is skipped, and isn't waited for). Where they were on disk.
   */
  async sweep(db: Db, owner: Owner, appId: string, before: Date): Promise<Pick<AppFileRow, "path" | "thumbPath">[]> {
    const old = await db.appFile.findMany({ where: { appId, key: null, dateCreated: { lt: before }, ...owned(owner) }, select: { appFileId: true } });
    if (old.length === 0) return [];
    return db.$queryRaw<{ path: string; thumbPath: string | null }[]>`
      DELETE FROM "AppFiles" WHERE "appFileId" IN (
        SELECT "appFileId" FROM "AppFiles" WHERE "appFileId" = ANY(${old.map((f) => f.appFileId)}::uuid[]) AND "key" IS NULL FOR UPDATE SKIP LOCKED
      ) RETURNING "path", "thumbPath"`;
  },
};
