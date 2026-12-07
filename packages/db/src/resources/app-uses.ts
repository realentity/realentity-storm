import { typeIdIn } from "./part-ids";
import { ownerWhere, StormNotFoundError, type Db, type Owner } from "./resolver";

/** M74-T5a: a use of an App (`uses:`) as chosen: which of the user's Apps fills it, and which of its data types. */
export interface AppUseRow {
  appUseId: string;
  /** The App that reads it. */
  appId: string;
  /** The use's name in that App. */
  name: string;
  /** The App it reads, and the acronym of its type read. */
  sourceAppId: string;
  sourceType: string;
}

/** M74-T5b1: its type by id, read with its acronym. */
const SELECT = { appUseId: true, appId: true, name: true, sourceAppId: true, sourceType: { select: { acronym: true } } } as const;

type Row = Omit<AppUseRow, "sourceType"> & { sourceType: { acronym: string } };

const rowOf = (row: Row): AppUseRow => ({ ...row, sourceType: row.sourceType.acronym });

/** The id of the type a use reads; one its App doesn't have is none. */
async function typeIdOf(db: Db, source: { appId: string; type: string }): Promise<string> {
  const typeId = await typeIdIn(db, source.appId, source.type);
  if (typeId === null) throw new StormNotFoundError("type");
  return typeId;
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

  /** A use filled with an App's type, or filled again. */
  async set(db: Db, owner: Owner, use: { appId: string; name: string }, source: { appId: string; type: string }): Promise<void> {
    await ownApp(db, owner, use.appId);
    const sourceTypeId = await typeIdOf(db, source);
    await db.appUse.upsert({
      where: { appId_name: { appId: use.appId, name: use.name } },
      create: { appId: use.appId, name: use.name, sourceAppId: source.appId, sourceTypeId },
      update: { sourceAppId: source.appId, sourceTypeId },
    });
  },

  /** A use filled, not chosen before. */
  async add(db: Db, owner: Owner, use: { appId: string; name: string }, source: { appId: string; type: string }): Promise<void> {
    await ownApp(db, owner, use.appId);
    await db.appUse.create({ data: { appId: use.appId, name: use.name, sourceAppId: source.appId, sourceTypeId: await typeIdOf(db, source) } });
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
