import { ownerWhere, StormNotFoundError, type Db, type Owner } from "./resolver";

/** M74-T5a: a use of an App (`uses:`) as chosen: which of the user's Apps fills it, and which of its data types. */
export interface AppUseRow {
  appUseId: string;
  /** The App that reads it. */
  appId: string;
  /** The use's name in that App. */
  name: string;
  /** The App it reads, and its type read: its id, and its acronym (to show, and to find its definition). */
  sourceAppId: string;
  sourceTypeId: string;
  sourceType: string;
}

/** M74-T5b1: its type by id, read with its acronym. */
const SELECT = { appUseId: true, appId: true, name: true, sourceAppId: true, sourceTypeId: true, sourceType: { select: { acronym: true } } } as const;

type Row = Omit<AppUseRow, "sourceType"> & { sourceType: { acronym: string } };

const rowOf = (row: Row): AppUseRow => ({ ...row, sourceType: row.sourceType.acronym });

/** The App of the type a use reads (by its id, M74-T5b1), one of the owner's; else none. */
async function sourceAppOf(db: Db, owner: Owner, source: { typeId: string }): Promise<string> {
  const type = await db.appType.findFirst({ where: { typeId: source.typeId, app: ownerWhere(owner) }, select: { appId: true } });
  if (!type) throw new StormNotFoundError("type");
  return type.appId;
}

/** The App is the owner's: a write into another user's App is none. */
async function ownApp(db: Db, owner: Owner, appId: string): Promise<void> {
  if (!("userId" in owner)) return;
  if ((await db.app.count({ where: { appId, userId: owner.userId } })) === 0) throw new StormNotFoundError("App");
}

/**
 * M74-T5a, one way in for the uses chosen: the only code that queries them (the table AppUses). Every call says whose
 * they are about; a use is reached by its App and name, or within an App (what it reads, or what reads it).
 */
export const appUses = {
  /** The uses chosen of these Apps. */
  async ofApps(db: Db, owner: Owner, appIds: readonly string[]): Promise<AppUseRow[]> {
    return (await db.appUse.findMany({ where: { appId: { in: [...appIds] }, app: ownerWhere(owner) }, select: SELECT })).map(rowOf);
  },

  /** A use of an App by its name; null: not chosen. */
  async tryGet(db: Db, owner: Owner, use: { appId: string; name: string }): Promise<AppUseRow | null> {
    const row = await db.appUse.findUnique({ where: { appId_name: { appId: use.appId, name: use.name }, app: ownerWhere(owner) }, select: SELECT });
    return row ? rowOf(row) : null;
  },

  /** The uses other Apps (or this one) read this App by, by name. */
  async readersOf(db: Db, owner: Owner, sourceAppId: string): Promise<AppUseRow[]> {
    return (await db.appUse.findMany({ where: { sourceAppId, app: ownerWhere(owner) }, orderBy: { name: "asc" }, select: SELECT })).map(rowOf);
  },

  /** A use filled with a type (by its id) of one of the owner's Apps, or filled again. */
  async set(db: Db, owner: Owner, use: { appId: string; name: string }, source: { typeId: string }): Promise<void> {
    await ownApp(db, owner, use.appId);
    const [sourceAppId, sourceTypeId] = [await sourceAppOf(db, owner, source), source.typeId];
    await db.appUse.upsert({
      where: { appId_name: { appId: use.appId, name: use.name } },
      create: { appId: use.appId, name: use.name, sourceAppId, sourceTypeId },
      update: { sourceAppId, sourceTypeId },
    });
  },

  /** A use filled, not chosen before. */
  async add(db: Db, owner: Owner, use: { appId: string; name: string }, source: { typeId: string }): Promise<void> {
    await ownApp(db, owner, use.appId);
    await db.appUse.create({ data: { appId: use.appId, name: use.name, sourceAppId: await sourceAppOf(db, owner, source), sourceTypeId: source.typeId } });
  },

  /** A use cleared: nothing fills it. */
  async clear(db: Db, owner: Owner, use: { appId: string; name: string }): Promise<void> {
    await db.appUse.deleteMany({ where: { appId: use.appId, name: use.name, app: ownerWhere(owner) } });
  },

  /** These chosen uses gone, by their ids. */
  async drop(db: Db, owner: Owner, appUseIds: readonly string[]): Promise<void> {
    await db.appUse.deleteMany({ where: { appUseId: { in: [...appUseIds] }, app: ownerWhere(owner) } });
  },
};
