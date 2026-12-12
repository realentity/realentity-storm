import {
  RESERVED_APP_ACRONYMS,
  resolveIn,
  StormLookupError,
  SYSTEM_APP_KEYS,
  SYSTEM_APPS,
  type StormLookup,
  type StormSignature,
  type SystemAppKey,
} from "@realentity/storm-shared";
import { type AppVersion, type Prisma } from "../generated/prisma/client";
import {
  chosenAcronym,
  orNull,
  ownerWhere,
  ownsScope,
  StormNotFoundError,
  StormSystemAppError,
  without,
  type Db,
  type NoArgs,
  type Owner,
  type UserOwner,
} from "./resolver";

/** What a read may ask for besides the row: its relations, or some of its fields. */
export type AppShape = { select?: Prisma.AppSelect | null; include?: Prisma.AppInclude | null };
/** A list: in the owner's Apps, with filters, an order and a page. */
export type AppListArgs = Pick<Prisma.AppFindManyArgs, "where" | "select" | "include" | "orderBy" | "take" | "skip">;

/**
 * An App as a Storm resource: the row with its id, acronym and title (its name). Asked for some fields (a
 * select), exactly those: what an answer passes on has nothing it didn't ask for.
 */
export type AppResource<A extends AppShape = NoArgs> = A extends { select: object }
  ? Prisma.AppGetPayload<A>
  : Prisma.AppGetPayload<A> & { id: string; acronym: string; title: string };

/** What a resolver reads whatever was selected (to find one by its title, a saved one's version). */
const IDENTITY = { appId: true, name: true, acronym: true, currentVersionId: true } as const;
type IdentityRow = { appId: string; name: string; acronym: string; currentVersionId: string | null };

function shaped(args: AppShape | undefined): AppShape {
  if (args?.select) return { select: { ...args.select, ...IDENTITY } };
  return args?.include ? { include: args.include } : {};
}

function asResource(row: unknown): AppResource {
  const app = row as IdentityRow;
  return { ...app, id: app.appId, title: app.name } as unknown as AppResource;
}

/** A row as asked for: with a select, only its fields; else the resource. */
function present<A extends AppShape>(row: unknown, args: AppShape | undefined): AppResource<A> {
  const select = args?.select as Record<string, unknown> | null | undefined;
  if (!select) return asResource(row) as unknown as AppResource<A>;
  return Object.fromEntries(Object.entries(row as object).filter(([key]) => select[key])) as AppResource<A>;
}

function signatureWhere(owner: Owner, signature: StormSignature<"app">): Prisma.AppWhereInput | null {
  if ("id" in signature) return { appId: signature.id, ...ownerWhere(owner) };
  return ownsScope(owner, signature.scope) ? { userId: signature.scope.userId, acronym: signature.acronym } : null;
}

async function get<A extends AppShape = NoArgs>(
  db: Db,
  owner: Owner,
  signature: StormSignature<"app">,
  args?: Prisma.SelectSubset<A, AppShape>,
): Promise<AppResource<A>> {
  const where = signatureWhere(owner, signature);
  const row = where ? await db.app.findFirst({ where, ...shaped(args as AppShape) }) : null;
  if (!row) throw new StormLookupError(signature, "none");
  return present<A>(row, args);
}

async function find<A extends AppShape = NoArgs>(
  db: Db,
  owner: Owner,
  lookup: StormLookup<"app">,
  args?: Prisma.SelectSubset<A, AppShape>,
): Promise<AppResource<A>> {
  if (!("title" in lookup)) return get(db, owner, lookup, args);
  if (!ownsScope(owner, lookup.scope)) throw new StormLookupError(lookup, "none");
  const all = await db.app.findMany({ where: { userId: lookup.scope.userId }, ...shaped(args as AppShape) });
  return present<A>(resolveIn(lookup, all.map(asResource)), args);
}

/** The owner's rows, with what a resolver always reads. */
function rowsOf(db: Db, owner: Owner, asked: AppListArgs): Promise<unknown[]> {
  return db.app.findMany({ ...asked, ...shaped(asked), where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
}

async function list<A extends AppListArgs = NoArgs>(
  db: Db,
  owner: Owner,
  args?: Prisma.SelectSubset<A, AppListArgs>,
): Promise<AppResource<A>[]> {
  const asked = (args ?? {}) as AppListArgs;
  return (await rowsOf(db, owner, asked)).map((row) => present<A>(row, asked));
}

async function current(db: Db, owner: Owner, signature: StormSignature<"app">): Promise<{ app: AppResource; version: AppVersion | null }> {
  const app = await get(db, owner, signature);
  const version = app.currentVersionId ? await db.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } }) : null;
  return { app, version };
}

/**
 * The acronym a new App with this title gets: made from it, free among the user's Apps and not one Storm's own Apps
 * hold (M77), even before the user has them.
 */
async function freeAcronymFor(db: Db, owner: UserOwner, title: string, wanted?: string): Promise<string> {
  const taken = await db.app.findMany({ where: { userId: owner.userId }, select: { acronym: true } });
  return chosenAcronym(wanted, title, "app", new Set([...RESERVED_APP_ACRONYMS, ...taken.map((row) => row.acronym)]));
}

/** What a write may set: never the id, the owner, the acronym or (M77) what kind of App it is. */
export type AppData = Omit<Prisma.AppUncheckedUpdateInput, "appId" | "userId" | "acronym" | "kind" | "systemKey">;
const FIXED = ["appId", "userId", "acronym", "kind", "systemKey"] as const;

/**
 * M77: the user's row of one of Storm's own Apps, made when it isn't there (with the user, by the migration, or here:
 * a test that cleared the Apps). An App of the user's holding its acronym (from before M77) is an error, not a pick.
 */
async function systemApp(db: Db, owner: UserOwner, key: SystemAppKey): Promise<AppResource> {
  const found = await db.app.findUnique({ where: { userId_systemKey: { userId: owner.userId, systemKey: key } } });
  if (found) return asResource(found);
  const { acronym, title } = SYSTEM_APPS[key];
  const holder = await db.app.findUnique({ where: { userId_acronym: { userId: owner.userId, acronym } }, select: { name: true } });
  if (holder) throw new Error(`The App "${holder.name}" holds "${acronym}", the acronym of Storm's own "${title}" App: delete it first`);
  const made = await db.app.createManyAndReturn({
    data: [{ userId: owner.userId, kind: "SYSTEM", systemKey: key, acronym, name: title }],
    skipDuplicates: true,
  });
  return made[0] ? asResource(made[0]) : asResource(await db.app.findUniqueOrThrow({ where: { userId_systemKey: { userId: owner.userId, systemKey: key } } }));
}

/** An App's versions, by their ids, within the owner's Apps. */
export type AppVersionShape = { select?: Prisma.AppVersionSelect | null; include?: Prisma.AppVersionInclude | null };
export type AppVersionListArgs = Pick<Prisma.AppVersionFindManyArgs, "where" | "select" | "include" | "orderBy" | "take" | "skip">;

async function getVersion<A extends AppVersionShape = NoArgs>(
  db: Db,
  owner: Owner,
  appVersionId: string,
  args?: Prisma.SelectSubset<A, AppVersionShape>,
): Promise<Prisma.AppVersionGetPayload<A>> {
  const row = await db.appVersion.findFirst({ where: { appVersionId, app: ownerWhere(owner) }, ...(args as AppVersionShape) });
  if (!row) throw new StormNotFoundError(`app version ${appVersionId}`);
  return row as unknown as Prisma.AppVersionGetPayload<A>;
}

async function listVersions<A extends AppVersionListArgs = NoArgs>(
  db: Db,
  owner: Owner,
  args?: Prisma.SelectSubset<A, AppVersionListArgs>,
): Promise<Prisma.AppVersionGetPayload<A>[]> {
  const asked = (args ?? {}) as AppVersionListArgs;
  const rows = await db.appVersion.findMany({ ...asked, where: { AND: [asked.where ?? {}, { app: ownerWhere(owner) }] } });
  return rows as unknown as Prisma.AppVersionGetPayload<A>[];
}

/**
 * M74-T2a/T2b: the user's Apps and their versions, by signature or lookup (resolver.ts), the only way to them. An
 * App's acronym is unique among the user's Apps and never changes; its title is its name.
 */
export const apps = {
  kind: "app" as const,

  /** The App a signature names, the owner's; or `StormLookupError`. */
  get,
  tryGet: <A extends AppShape = NoArgs>(db: Db, owner: Owner, signature: StormSignature<"app">, args?: Prisma.SelectSubset<A, AppShape>) =>
    orNull(get(db, owner, signature, args)),

  /** The App a lookup names: by signature, or the one App with that title (never a pick among several). */
  find,
  tryFind: <A extends AppShape = NoArgs>(db: Db, owner: Owner, lookup: StormLookup<"app">, args?: Prisma.SelectSubset<A, AppShape>) =>
    orNull(find(db, owner, lookup, args)),

  /** The owner's Apps, with filters. */
  list,
  count: (db: Db, owner: Owner, where: Prisma.AppWhereInput = {}) => db.app.count({ where: { AND: [where, ownerWhere(owner)] } }),

  /** An App with its current version (none before its first save). */
  current,
  tryCurrent: (db: Db, owner: Owner, signature: StormSignature<"app">) => orNull(current(db, owner, signature)),

  /** The owner's saved Apps (those with a current version), with it, in the list's order. */
  async listCurrent<A extends AppListArgs = NoArgs>(
    db: Db,
    owner: Owner,
    args?: Prisma.SelectSubset<A, AppListArgs>,
  ): Promise<{ app: AppResource<A>; version: AppVersion }[]> {
    const asked = (args ?? {}) as AppListArgs;
    const saved = (await rowsOf(db, owner, {
      ...asked,
      where: { AND: [asked.where ?? {}, { currentVersionId: { not: null } }] },
    })) as IdentityRow[];
    const byId = new Map(
      (await db.appVersion.findMany({ where: { appVersionId: { in: saved.map((row) => row.currentVersionId!) } } })).map((v) => [
        v.appVersionId,
        v,
      ]),
    );
    return saved.flatMap((row) => {
      const version = byId.get(row.currentVersionId!);
      return version ? [{ app: present<A>(row, asked), version }] : [];
    });
  },

  freeAcronym: freeAcronymFor,

  /** A new App of the owner's (never one of Storm's own); its acronym made from its title (its name), free among the user's Apps. */
  async create(
    db: Db,
    owner: UserOwner,
    data: Omit<Prisma.AppUncheckedCreateInput, "appId" | "userId" | "acronym" | "kind" | "systemKey">,
    acronym?: string,
  ): Promise<AppResource> {
    const free = await freeAcronymFor(db, owner, data.name, acronym);
    return asResource(await db.app.create({ data: { ...without(data, FIXED), userId: owner.userId, acronym: free } }));
  },

  /** M77: the user's row of one of Storm's own Apps; made if it isn't there. */
  system: systemApp,

  /** M77: the user's rows of all Storm's own Apps, made where missing (the seed, for each user). */
  async ensureSystem(db: Db, owner: UserOwner): Promise<AppResource[]> {
    const made: AppResource[] = [];
    for (const key of SYSTEM_APP_KEYS) made.push(await systemApp(db, owner, key));
    return made;
  },

  /** Changes the App a signature names (by its id). Storm's own (M77) keep their title: their `name` is refused. */
  async update(db: Db, owner: Owner, signature: StormSignature<"app">, data: AppData): Promise<AppResource> {
    const app = await get(db, owner, signature, { select: { appId: true, name: true, kind: true } });
    const changed = without(data, FIXED);
    if (app.kind === "SYSTEM" && changed.name !== undefined && changed.name !== app.name) throw new StormSystemAppError(app.name, "renamed");
    return asResource(await db.app.update({ where: { appId: app.appId }, data: changed }));
  },

  /** Deletes the App a signature names (by its id): its versions, data and files go with it. Never Storm's own (M77). */
  async delete(db: Db, owner: Owner, signature: StormSignature<"app">): Promise<void> {
    const app = await get(db, owner, signature, { select: { appId: true, name: true, kind: true } });
    if (app.kind === "SYSTEM") throw new StormSystemAppError(app.name, "deleted");
    await db.app.delete({ where: { appId: app.appId } });
  },

  versions: {
    /** A version of one of the owner's Apps; or `StormNotFoundError`. */
    get: getVersion,
    tryGet: <A extends AppVersionShape = NoArgs>(
      db: Db,
      owner: Owner,
      appVersionId: string,
      args?: Prisma.SelectSubset<A, AppVersionShape>,
    ) => orNull(getVersion(db, owner, appVersionId, args)),

    /** Versions of the owner's Apps, with filters. */
    list: listVersions,
    /** The first version of the owner's Apps that the filters answer, in the order asked; or null. */
    async first<A extends AppVersionListArgs = NoArgs>(
      db: Db,
      owner: Owner,
      args?: Prisma.SelectSubset<A, AppVersionListArgs>,
    ): Promise<Prisma.AppVersionGetPayload<A> | null> {
      const [row] = await listVersions(db, owner, { ...(args as AppVersionListArgs), take: 1 });
      return (row ?? null) as Prisma.AppVersionGetPayload<A> | null;
    },
    count: (db: Db, owner: Owner, where: Prisma.AppVersionWhereInput = {}) =>
      db.appVersion.count({ where: { AND: [where, { app: ownerWhere(owner) }] } }),

    /** A new version of the App a signature names. */
    async create(
      db: Db,
      owner: Owner,
      signature: StormSignature<"app">,
      data: Omit<Prisma.AppVersionUncheckedCreateInput, "appVersionId" | "appId">,
    ): Promise<AppVersion> {
      const app = await get(db, owner, signature, { select: { appId: true, name: true, kind: true } });
      // M77: Storm's own Apps have no text: nothing to save, so nothing to edit.
      if (app.kind === "SYSTEM") throw new StormSystemAppError(app.name, "edited");
      const appId = app.appId;
      return db.appVersion.create({ data: { ...without(data, ["appVersionId", "appId"] as const), appId } });
    },

    /** Changes a version (by its id) of one of the owner's Apps. */
    async update(
      db: Db,
      owner: Owner,
      appVersionId: string,
      data: Omit<Prisma.AppVersionUncheckedUpdateInput, "appVersionId" | "appId">,
    ): Promise<AppVersion> {
      await getVersion(db, owner, appVersionId, { select: { appVersionId: true } });
      return db.appVersion.update({ where: { appVersionId }, data: without(data, ["appVersionId", "appId"] as const) });
    },
  },
};
