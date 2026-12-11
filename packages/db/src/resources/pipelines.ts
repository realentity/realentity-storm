import { resolveIn, StormLookupError, type StormLookup, type StormScopes, type StormSignature } from "@realentity/storm-shared";
import { type PipelineVersion, type Prisma } from "../generated/prisma/client";
import {
  chosenAcronym,
  orNull,
  ownerWhere,
  ownsScope,
  StormNotFoundError,
  without,
  type Db,
  type NoArgs,
  type Owner,
  type UserOwner,
} from "./resolver";

/** What a read may ask for besides the row: its relations, or some of its fields. */
export type PipelineShape = { select?: Prisma.PipelineSelect | null; include?: Prisma.PipelineInclude | null };
/** A list: in the owner's pipelines, with filters, an order and a page. */
export type PipelineListArgs = Pick<Prisma.PipelineFindManyArgs, "where" | "select" | "include" | "orderBy" | "take" | "skip">;

/**
 * A pipeline as a Storm resource: the row with its id, acronym and title (its name). Asked for some fields (a
 * select), exactly those: what an answer passes on has nothing it didn't ask for.
 */
export type PipelineResource<A extends PipelineShape = NoArgs> = A extends { select: object }
  ? Prisma.PipelineGetPayload<A>
  : Prisma.PipelineGetPayload<A> & { id: string; acronym: string; title: string };

/** What a resolver reads whatever was selected (to find one by its title, a saved one's version). */
const IDENTITY = { pipelineId: true, name: true, acronym: true, currentVersionId: true } as const;
type IdentityRow = { pipelineId: string; name: string; acronym: string; currentVersionId: string | null };

function shaped(args: PipelineShape | undefined): PipelineShape {
  if (args?.select) return { select: { ...args.select, ...IDENTITY } };
  return args?.include ? { include: args.include } : {};
}

function asResource(row: unknown): PipelineResource {
  const pipeline = row as IdentityRow;
  return { ...pipeline, id: pipeline.pipelineId, title: pipeline.name } as unknown as PipelineResource;
}

/** A row as asked for: with a select, only its fields; else the resource. */
function present<A extends PipelineShape>(row: unknown, args: PipelineShape | undefined): PipelineResource<A> {
  const select = args?.select as Record<string, unknown> | null | undefined;
  if (!select) return asResource(row) as unknown as PipelineResource<A>;
  return Object.fromEntries(Object.entries(row as object).filter(([key]) => select[key])) as PipelineResource<A>;
}

/** The owner's pipelines in a scope: one App's, or those of no App. */
function inScope(owner: Owner, scope: StormScopes["pipeline"]): Prisma.PipelineWhereInput | null {
  if ("userId" in scope) return ownsScope(owner, scope) ? { userId: scope.userId, appId: null } : null;
  return { ...ownerWhere(owner), appId: scope.appId };
}

function signatureWhere(owner: Owner, signature: StormSignature<"pipeline">): Prisma.PipelineWhereInput | null {
  if ("id" in signature) return { pipelineId: signature.id, ...ownerWhere(owner) };
  const scope = inScope(owner, signature.scope);
  return scope && { ...scope, acronym: signature.acronym };
}

async function get<A extends PipelineShape = NoArgs>(
  db: Db,
  owner: Owner,
  signature: StormSignature<"pipeline">,
  args?: Prisma.SelectSubset<A, PipelineShape>,
): Promise<PipelineResource<A>> {
  const where = signatureWhere(owner, signature);
  const row = where ? await db.pipeline.findFirst({ where, ...shaped(args as PipelineShape) }) : null;
  if (!row) throw new StormLookupError(signature, "none");
  return present<A>(row, args);
}

async function find<A extends PipelineShape = NoArgs>(
  db: Db,
  owner: Owner,
  lookup: StormLookup<"pipeline">,
  args?: Prisma.SelectSubset<A, PipelineShape>,
): Promise<PipelineResource<A>> {
  if (!("title" in lookup)) return get(db, owner, lookup, args);
  const scope = inScope(owner, lookup.scope);
  if (!scope) throw new StormLookupError(lookup, "none");
  const all = await db.pipeline.findMany({ where: scope, ...shaped(args as PipelineShape) });
  return present<A>(resolveIn(lookup, all.map(asResource)), args);
}

/** The owner's rows, with what a resolver always reads. */
function rowsOf(db: Db, owner: Owner, asked: PipelineListArgs): Promise<unknown[]> {
  return db.pipeline.findMany({ ...asked, ...shaped(asked), where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
}

async function list<A extends PipelineListArgs = NoArgs>(
  db: Db,
  owner: Owner,
  args?: Prisma.SelectSubset<A, PipelineListArgs>,
): Promise<PipelineResource<A>[]> {
  const asked = (args ?? {}) as PipelineListArgs;
  return (await rowsOf(db, owner, asked)).map((row) => present<A>(row, asked));
}

async function current(
  db: Db,
  owner: Owner,
  signature: StormSignature<"pipeline">,
): Promise<{ pipeline: PipelineResource; version: PipelineVersion | null }> {
  const pipeline = await get(db, owner, signature);
  const version = pipeline.currentVersionId
    ? await db.pipelineVersion.findUnique({ where: { pipelineVersionId: pipeline.currentVersionId } })
    : null;
  return { pipeline, version };
}

/**
 * The acronym a new pipeline with this title gets: made from it, free among all the user's pipelines, so it stays
 * free in whichever App the pipeline goes to (T2c makes an App's pipelines' acronyms its file's keys).
 */
async function freeAcronymFor(db: Db, owner: UserOwner, title: string, wanted?: string): Promise<string> {
  const taken = await db.pipeline.findMany({ where: { userId: owner.userId }, select: { acronym: true } });
  return chosenAcronym(wanted, title, "pipeline", new Set(taken.map((row) => row.acronym)));
}

/** What a write may set: never the id, the owner or the acronym. */
export type PipelineData = Omit<Prisma.PipelineUncheckedUpdateInput, "pipelineId" | "userId" | "acronym">;
const FIXED = ["pipelineId", "userId", "acronym"] as const;

/** A pipeline's versions, by their ids, within the owner's pipelines. */
export type PipelineVersionShape = { select?: Prisma.PipelineVersionSelect | null; include?: Prisma.PipelineVersionInclude | null };
export type PipelineVersionListArgs = Pick<
  Prisma.PipelineVersionFindManyArgs,
  "where" | "select" | "include" | "orderBy" | "take" | "skip"
>;
const VERSION_FIXED = ["pipelineVersionId", "pipelineId"] as const;

async function getVersion<A extends PipelineVersionShape = NoArgs>(
  db: Db,
  owner: Owner,
  pipelineVersionId: string,
  args?: Prisma.SelectSubset<A, PipelineVersionShape>,
): Promise<Prisma.PipelineVersionGetPayload<A>> {
  const row = await db.pipelineVersion.findFirst({
    where: { pipelineVersionId, pipeline: ownerWhere(owner) },
    ...(args as PipelineVersionShape),
  });
  if (!row) throw new StormNotFoundError(`pipeline version ${pipelineVersionId}`);
  return row as unknown as Prisma.PipelineVersionGetPayload<A>;
}

async function listVersions<A extends PipelineVersionListArgs = NoArgs>(
  db: Db,
  owner: Owner,
  args?: Prisma.SelectSubset<A, PipelineVersionListArgs>,
): Promise<Prisma.PipelineVersionGetPayload<A>[]> {
  const asked = (args ?? {}) as PipelineVersionListArgs;
  const rows = await db.pipelineVersion.findMany({ ...asked, where: { AND: [asked.where ?? {}, { pipeline: ownerWhere(owner) }] } });
  return rows as unknown as Prisma.PipelineVersionGetPayload<A>[];
}

/**
 * M74-T2a/T2b: the user's pipelines and their versions, by signature or lookup (resolver.ts), the only way to them. A
 * pipeline's acronym is unique in its App, or among the user's pipelines of no App, and never changes; its title is
 * its name; its App is the one its current version is in.
 */
export const pipelines = {
  kind: "pipeline" as const,

  /** The pipeline a signature names, the owner's; or `StormLookupError`. */
  get,
  tryGet: <A extends PipelineShape = NoArgs>(
    db: Db,
    owner: Owner,
    signature: StormSignature<"pipeline">,
    args?: Prisma.SelectSubset<A, PipelineShape>,
  ) => orNull(get(db, owner, signature, args)),

  /** The pipeline a lookup names: by signature, or the one in its scope with that title (never a pick among several). */
  find,
  tryFind: <A extends PipelineShape = NoArgs>(
    db: Db,
    owner: Owner,
    lookup: StormLookup<"pipeline">,
    args?: Prisma.SelectSubset<A, PipelineShape>,
  ) => orNull(find(db, owner, lookup, args)),

  /** The owner's pipelines, with filters. */
  list,
  count: (db: Db, owner: Owner, where: Prisma.PipelineWhereInput = {}) => db.pipeline.count({ where: { AND: [where, ownerWhere(owner)] } }),

  /** A pipeline with its current version (none before its first save). */
  current,
  tryCurrent: (db: Db, owner: Owner, signature: StormSignature<"pipeline">) => orNull(current(db, owner, signature)),

  /** The owner's saved pipelines (those with a current version), with it, in the list's order. */
  async listCurrent<A extends PipelineListArgs = NoArgs>(
    db: Db,
    owner: Owner,
    args?: Prisma.SelectSubset<A, PipelineListArgs>,
  ): Promise<{ pipeline: PipelineResource<A>; version: PipelineVersion }[]> {
    const asked = (args ?? {}) as PipelineListArgs;
    const saved = (await rowsOf(db, owner, {
      ...asked,
      where: { AND: [asked.where ?? {}, { currentVersionId: { not: null } }] },
    })) as IdentityRow[];
    const byId = new Map(
      (await db.pipelineVersion.findMany({ where: { pipelineVersionId: { in: saved.map((row) => row.currentVersionId!) } } })).map((v) => [
        v.pipelineVersionId,
        v,
      ]),
    );
    return saved.flatMap((row) => {
      const version = byId.get(row.currentVersionId!);
      return version ? [{ pipeline: present<A>(row, asked), version }] : [];
    });
  },

  freeAcronym: freeAcronymFor,

  /** A new pipeline of the owner's; its acronym made from its title (its name), free among all the user's pipelines. */
  async create(
    db: Db,
    owner: UserOwner,
    data: Omit<Prisma.PipelineUncheckedCreateInput, "pipelineId" | "userId" | "acronym">,
    acronym?: string,
  ): Promise<PipelineResource> {
    const free = await freeAcronymFor(db, owner, data.name, acronym);
    return asResource(await db.pipeline.create({ data: { ...without(data, FIXED), userId: owner.userId, acronym: free } }));
  },

  /** Changes the pipeline a signature names (by its id). */
  async update(db: Db, owner: Owner, signature: StormSignature<"pipeline">, data: PipelineData): Promise<PipelineResource> {
    const { pipelineId } = await get(db, owner, signature, { select: { pipelineId: true } });
    return asResource(await db.pipeline.update({ where: { pipelineId }, data: without(data, FIXED) }));
  },

  /** Deletes the pipeline a signature names (by its id): its versions and runs go with it. */
  async delete(db: Db, owner: Owner, signature: StormSignature<"pipeline">): Promise<void> {
    const { pipelineId } = await get(db, owner, signature, { select: { pipelineId: true } });
    await db.pipeline.delete({ where: { pipelineId } });
  },

  /**
   * M74-T9d: in a transaction, the user's pipeline (by its id) locked until it ends, against another save of it (its
   * row, FOR NO KEY UPDATE: what only refers to it doesn't wait). Another user's, or none, locks nothing.
   */
  async lock(db: Db, owner: UserOwner, pipelineId: string): Promise<void> {
    await db.$queryRaw`SELECT 1 AS held FROM "Pipelines" WHERE "pipelineId" = ${pipelineId}::uuid AND "userId" = ${owner.userId}::uuid FOR NO KEY UPDATE`;
  },

  versions: {
    /** A version of one of the owner's pipelines; or `StormNotFoundError`. */
    get: getVersion,
    tryGet: <A extends PipelineVersionShape = NoArgs>(
      db: Db,
      owner: Owner,
      pipelineVersionId: string,
      args?: Prisma.SelectSubset<A, PipelineVersionShape>,
    ) => orNull(getVersion(db, owner, pipelineVersionId, args)),

    /** Versions of the owner's pipelines, with filters. */
    list: listVersions,
    /** The first version of the owner's pipelines that the filters answer, in the order asked; or null. */
    async first<A extends PipelineVersionListArgs = NoArgs>(
      db: Db,
      owner: Owner,
      args?: Prisma.SelectSubset<A, PipelineVersionListArgs>,
    ): Promise<Prisma.PipelineVersionGetPayload<A> | null> {
      const [row] = await listVersions(db, owner, { ...(args as PipelineVersionListArgs), take: 1 });
      return (row ?? null) as Prisma.PipelineVersionGetPayload<A> | null;
    },
    count: (db: Db, owner: Owner, where: Prisma.PipelineVersionWhereInput = {}) =>
      db.pipelineVersion.count({ where: { AND: [where, { pipeline: ownerWhere(owner) }] } }),

    /** A new version of the pipeline a signature names. */
    async create(
      db: Db,
      owner: Owner,
      signature: StormSignature<"pipeline">,
      data: Omit<Prisma.PipelineVersionUncheckedCreateInput, "pipelineVersionId" | "pipelineId">,
    ): Promise<PipelineVersion> {
      const { pipelineId } = await get(db, owner, signature, { select: { pipelineId: true } });
      return db.pipelineVersion.create({ data: { ...without(data, VERSION_FIXED), pipelineId } });
    },

    /** Changes a version (by its id) of one of the owner's pipelines. */
    async update(
      db: Db,
      owner: Owner,
      pipelineVersionId: string,
      data: Omit<Prisma.PipelineVersionUncheckedUpdateInput, "pipelineVersionId" | "pipelineId">,
    ): Promise<PipelineVersion> {
      await getVersion(db, owner, pipelineVersionId, { select: { pipelineVersionId: true } });
      return db.pipelineVersion.update({ where: { pipelineVersionId }, data: without(data, VERSION_FIXED) });
    },

    /** Deletes a version (by its id) of one of the owner's pipelines (a draft: its dry runs go first). */
    async delete(db: Db, owner: Owner, pipelineVersionId: string): Promise<void> {
      await getVersion(db, owner, pipelineVersionId, { select: { pipelineVersionId: true } });
      await db.pipelineVersion.delete({ where: { pipelineVersionId } });
    },
  },
};

/** M74-T2d: what `shownPipeline` (storm-shared) shows a pipeline by: its title and its App's. */
export const PIPELINE_SHOWN = { name: true, app: { select: { name: true } } } as const;
