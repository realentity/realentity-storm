import {
  AppBusyError,
  AppPausedError,
  appTypes,
  appUses,
  apps,
  dataItems,
  lockAppShared,
  lockItems,
  type AppFileRow,
  type AppPartIds,
  type DataItem,
  type Prisma,
  type PrismaClient,
} from "@realentity/storm-db";
import { attachFiles, releaseFiles, removeFromDisk } from "@realentity/storm-files";
import {
  addedByHand,
  canMove,
  canonicalJson,
  caselessFields,
  keyOf,
  nextValue,
  comparableSealed,
  credentialAt,
  credentialFields,
  declaredOnly,
  encryptedFields,
  identifiedUses,
  entityItem,
  FILE_KINDS,
  fileRefId,
  inPlace,
  matchesAll,
  readAppSource,
  sealedAt,
  titleFromAcronym,
  typeTitle,
  useProblems,
  valueAt,
  withTextLists,
  type AppDefinition,
  type AppUse,
  type Condition,
  type DataType,
  type SealedValue,
  isAcronym,
} from "@realentity/storm-shared";
import { type CredentialVault } from "../secrets/credential-vault";
import { type StepContext, type StepExecutor } from "../runner/step-executor";

type Item = Record<string, unknown>;
/** The client, or a transaction of it. */
type Db = Prisma.TransactionClient;

/** How long a change of an App's data waits for a save of the App: longer than one may take (10 minutes, the api's SAVE_MS). */
const LOCK_WAIT_MS = 660_000;
/** How long it may then take: 50,000 items took about a minute. A save of the App waits less, then says to try again. */
const WORK_MS = 600_000;

/**
 * M72-T7: a change of an App's data by a pipeline: `work` in one transaction, never during a save of the App. It reads
 * the App in it, as it is then. Of a paused App, only a run that started before the pause changes it (M72-T7e).
 */
export function changingData<T>(
  prisma: PrismaClient,
  appId: string,
  context: Pick<StepContext, "runId" | "userId">,
  work: (tx: Db) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await lockAppShared(tx, appId, LOCK_WAIT_MS);
      const app = await apps.tryGet(tx, { userId: context.userId }, { kind: "app", id: appId }, { select: { name: true, pausedAt: true } });
      if (app?.pausedAt) {
        const run = await tx.run.findUnique({ where: { runId: context.runId }, select: { startedAt: true } });
        if (!run || run.startedAt >= app.pausedAt) throw new AppPausedError(app.name, "its data changes only by the runs that started before");
      }
      return work(tx);
    },
    { maxWait: 10_000, timeout: LOCK_WAIT_MS + WORK_MS },
  );
}

/** The pipeline's App and one of its types, as its current version says (M30). */
export async function appType(
  prisma: Db,
  context: StepContext,
  typeName: string,
): Promise<{ appId: string; app: AppDefinition; type: DataType; ids: AppPartIds; typeId: string }> {
  const { appId, app } = await pipelineApp(prisma, context, typeName);
  const type = Object.hasOwn(app.types, typeName) ? app.types[typeName] : undefined;
  // M74-T5b1: the App's ids, taken once: what reads or writes its data passes them on. M74-T5c: only while those the
  // version was saved with are still them.
  const ids = await appTypes.ids(prisma, { userId: context.userId }, { kind: "app", id: appId }, context.typeIds);
  const typeId = ids.tryType(typeName);
  if (!type || typeId === null) throw new Error(`"${app.title}" has no type "${typeName}"`);
  return { appId, app, type, ids, typeId };
}

/** The pipeline's App as its current version says. */
async function pipelineApp(prisma: Db, context: StepContext, typeName: string): Promise<{ appId: string; app: AppDefinition }> {
  if (!context.app) throw new Error(`${typeName} is an App's type, and this pipeline has no app:`);
  // M39-T3: by the id its version was saved with; else by the acronym its text names it by (M74-T2c1).
  const owner = { userId: context.userId };
  const appId =
    context.appId ?? (isAcronym(context.app) ? (await apps.tryGet(prisma, owner, { kind: "app", acronym: context.app, scope: owner }))?.appId : undefined);
  const found = appId ? await apps.tryCurrent(prisma, owner, { kind: "app", id: appId }) : null;
  if (!found?.version) throw new Error(`There is no App "${context.app}"`);
  return { appId: found.app.appId, app: readAppSource(found.version.source) };
}

/**
 * M66: a use of another App's type (`uses:`), as it is filled now: the user's App chosen for it (by id), its type,
 * and only if it still fits. Never another user's App; never one not chosen.
 */
async function usedType(
  prisma: PrismaClient,
  context: StepContext,
  appId: string,
  app: AppDefinition,
  name: string,
  use: AppUse,
): Promise<{ appId: string; typeId: string; typeName: string; type: DataType } | null> {
  const notChosen = () => {
    // An optional use not chosen reads nothing: the App works without it.
    if (use.optional) return null;
    throw new Error(`${name} isn't chosen yet: choose which of your Apps it comes from, on ${app.title}'s page`);
  };
  const chosen = await appUses.tryGet(prisma, { userId: context.userId }, { appId, name });
  if (!chosen) return notChosen();
  const used = await apps.tryCurrent(prisma, { userId: context.userId }, { kind: "app", id: chosen.sourceAppId });
  const { app: owner, version } = used ?? { app: null, version: null };
  if (!owner || !version) return notChosen();
  const definition = readAppSource(version.source);
  const type = Object.hasOwn(definition.types, chosen.sourceType) ? definition.types[chosen.sourceType] : undefined;
  const problems = type ? useProblems(use, type, identifiedUses(app).has(name)) : [`it has no type ${chosen.sourceType} any more`];
  // M74-T4c: the type by its title, what people read.
  const shown = type ? typeTitle(type, chosen.sourceType) : titleFromAcronym(chosen.sourceType);
  if (!type || problems.length > 0) throw new Error(`${owner.name} › ${shown} no longer fits ${name}: ${problems.join("; ")}. Choose again on ${app.title}'s page`);
  return { appId: owner.appId, typeId: chosen.sourceTypeId, typeName: chosen.sourceType, type };
}

interface SaveEntitiesInput {
  items: Item[];
  type: string;
  fields?: string[];
  complete: boolean;
  /** Every item to this stage (M33: data.save { stage: skipped }), as the moves allow a pipeline. */
  stage?: string;
}

/** An entity's stage as a field of its item (M32); nothing for a type without stages. */
export function stageOf(type: DataType, stage: string | null) {
  return type.stages ? { field: type.stages.field, value: stage } : undefined;
}

/**
 * data.save { type } (M30): each item checked against its type (fields as their kinds, a wrong one left out, an item
 * without a required field not saved), kept by the type's key. Says what was added, changed and, for a complete
 * list, removed, as a collection does, and tells pipelines watching the type (entity.changed). The user's
 * (`mine`) fields are never written. With stages (M32), a new entity starts at the stage its item gives when that is
 * one of the type's states (M73-T3: a trial from its first email), else at `initial`; after that, the stage an item
 * gives is taken only when a move by: [pipeline] allows it (an email re-read never moves it back): otherwise it is
 * said in `invalid`. A dry run saves and tells nothing. All of it is one transaction that a save of the App waits
 * for, or that waits for it; the pipelines are told, and the files replaced go from disk, after it (M72-T7).
 */
export async function saveEntities(
  prisma: PrismaClient,
  input: SaveEntitiesInput,
  context: StepContext,
  filesRoot?: string,
  /** M52: seals encrypted fields; without it, an item giving one isn't saved. */
  vault?: CredentialVault,
): Promise<unknown> {
  if (context.dryRun) return (await writeEntities(prisma, input, context, filesRoot, vault)).result;
  const { appId } = await pipelineApp(prisma, context, input.type);
  const { result, app, events, released } = await changingData(prisma, appId, context, async (tx) => {
    const written = await writeEntities(tx, input, context, filesRoot, vault);
    // By name (before M39), the pipeline's App may be another one since: the lock is the first one's.
    if (written.appId !== appId) throw new AppBusyError();
    return written;
  });
  if (filesRoot) await removeFromDisk(filesRoot, released);
  for (const event of events) await context.emit?.("entity.changed", { app, appId, type: input.type, ...event, by: "pipeline" });
  return result;
}

/** What was saved, what to tell the pipelines, and the files to remove from disk: both once it is saved for good. */
interface Written {
  appId: string;
  app: string;
  result: unknown;
  events: Record<string, unknown>[];
  released: AppFileRow[];
}

async function writeEntities(
  prisma: Db,
  { items, type: typeName, fields, complete, stage: everyStage }: SaveEntitiesInput,
  context: StepContext,
  filesRoot?: string,
  vault?: CredentialVault,
): Promise<Written> {
  const { appId, app, type, ids, typeId } = await appType(prisma, context, typeName);
  if (type.mine) throw new Error(`${typeName} is a type of mine: pipelines read it, only the user writes it`);
  // M45: the App may have started adding by hand after the pipeline was saved; what I added would be marked removed.
  if (complete && addedByHand(app, typeName)) throw new Error(`${typeName} is added by hand too: a pipeline's list can't be complete`);
  const stages = type.stages;
  const invalid: { key: string | null; saved: boolean; problems: string[] }[] = [];
  // Locked before they are read: an edit saved since would be lost here, and a file it added removed as no one's.
  const keys = [...new Set(items.flatMap((item) => keyOf(type, item) ?? []))];
  const [owner, scope] = [{ userId: context.userId }, { typeId }];
  if (!context.dryRun) await lockItems(prisma, owner, [typeId], complete ? undefined : keys);
  const saved = await dataItems.list(prisma, owner, scope, complete ? {} : { keys });
  const before = new Map<string, DataItem>(saved.map((e) => [e.key, e]));
  // M72-T7e: each item over what pipelines wrote before, by one rule for every kind of value (nextValue): what it
  // doesn't give, or gives as another kind, stays; an item given twice, the second over the first.
  const keyed = new Map<string, { value: Item; sent: string[]; stage?: string }>();
  for (const given of items) {
    const key = keyOf(type, given);
    const earlier = key === null ? undefined : keyed.get(key);
    const old = key === null ? undefined : before.get(key);
    const checked = nextValue(type, given, earlier?.value ?? old?.value ?? null, old?.mine ?? {});
    if (checked.problems.length > 0) invalid.push({ key: checked.key, saved: !checked.rejected, problems: checked.problems });
    if (checked.rejected || !checked.key) continue;
    // The stage isn't part of what pipelines write: it moves by the type's moves.
    const wanted = stages ? (everyStage ?? valueAt(checked.value, stages.field)) : undefined;
    if (stages) delete checked.value[stages.field];
    const sent = [...new Set([...(earlier?.sent ?? []), ...checked.sent])];
    keyed.set(checked.key, { value: checked.value, sent, ...(typeof wanted === "string" ? { stage: wanted } : {}) });
  }
  // A key Storm made (M48) is new: locked too, as nothing can hold it yet.
  const made = complete ? [] : [...keyed.keys()].filter((key) => !before.has(key));
  if (!context.dryRun && made.length > 0) await lockItems(prisma, owner, [typeId], made);
  const now = new Date();
  const added: Item[] = [];
  const changed: { key: string; item: Item; before: Item; after: Item }[] = [];
  const events: Record<string, unknown>[] = [];
  const writes: { key: string; value: Item; stage: string | null; stageDates: Record<string, string> }[] = [];
  const fileFields = Object.entries(type.fields).flatMap(([name, f]) => (FILE_KINDS.includes(f.type) ? [name] : []));
  for (const [key, { value, sent, stage: wanted }] of keyed) {
    const old = before.get(key);
    // Only what the item gave: a value kept is attached or sealed already.
    // M46: a file field: a file file.keep kept for this type and field (attached now), never another entity's. One that
    // isn't is as a value of another kind: the one there stays.
    for (const name of fileFields.filter((f) => sent.includes(f))) {
      const attached = filesRoot && !context.dryRun ? await attachOne(prisma, owner, { ids, type: typeName, key }, value, name) : dryFile(value, name, filesRoot);
      if (attached === null) {
        const kept = old ? valueAt(old.value, name) : undefined;
        if (kept === undefined) delete value[name];
        else value[name] = kept;
        invalid.push({ key, saved: true, problems: [`${name} isn't a file file.keep kept for ${typeName}.${name}`] });
      }
    }
    // M52: an encrypted field sealed for this entity.
    for (const name of encryptedFields(type).filter((f) => sent.includes(f))) {
      if (!vault) throw new Error(`${typeName}.${name} is encrypted, and this worker has no key to seal it`);
      const held = old ? old.value[name] : undefined;
      value[name] = vault.sealFor(sealedAt({ ...ids.field(typeName, name), key }), value[name] as string | SealedValue, held);
    }
    const isNew = !old || old.removedAt !== null;
    // M73-T3: one with no stage yet (a new one) starts at the stage it gives, if it is a state: moves are changes.
    const first = stages && wanted !== undefined && stages.states.includes(wanted) ? wanted : undefined;
    const current = stages ? (old?.stage ?? first ?? stages.initial) : null;
    let stage = current;
    if (stages && wanted !== undefined && wanted !== current) {
      if (canMove(stages, current!, wanted, "pipeline")) stage = wanted;
      else invalid.push({ key, saved: true, problems: [`${stages.field} can't move from ${current} to ${wanted}`] });
    }
    const stageDates = { ...(old?.stageDates ?? {}) };
    if (stage && !stageDates[stage]) stageDates[stage] = now.toISOString();
    const move = stage !== (old?.stage ?? null) && stage ? { from: old?.stage ?? null, to: stage } : null;
    writes.push({ key, value, stage, stageDates });
    const item = entityItem(value, old?.mine, stageOf(type, stage));

    if (isNew) {
      added.push(item);
      events.push({ key, item, before: null, changed: Object.keys(type.fields).filter((f) => valueAt(item, f) !== undefined && valueAt(item, f) !== null), stage: move });
      continue;
    }
    const previous = entityItem(old.value, old.mine, stageOf(type, old.stage));
    const compared = fields ?? [...new Set([...Object.keys(type.fields), ...Object.keys(old.value), ...Object.keys(value)])];
    const differs = [...compared, ...(move && stages && !compared.includes(stages.field) ? [stages.field] : [])].filter(
      (f) => canonicalJson(comparableSealed(valueAt(previous, f) ?? null)) !== canonicalJson(comparableSealed(valueAt(item, f) ?? null)),
    );
    if (differs.length === 0) continue;
    changed.push({
      key,
      item,
      before: Object.fromEntries(differs.map((f) => [f, valueAt(previous, f) ?? null])),
      after: Object.fromEntries(differs.map((f) => [f, valueAt(item, f) ?? null])),
    });
    events.push({ key, item, before: previous, changed: differs, stage: move });
  }
  const gone = complete ? saved.filter((e) => !e.removedAt && !keyed.has(e.key)) : [];

  const released: AppFileRow[] = [];
  if (!context.dryRun) {
    await dataItems.save(prisma, owner, scope, writes, now);
    await dataItems.markRemoved(prisma, owner, gone.map((e) => e.id), now);
    if (fileFields.length > 0 && filesRoot) {
      for (const { key, value } of writes) released.push(...(await releaseFiles(prisma, owner, { typeId, key }, value, before.get(key)?.mine)));
    }
  }
  const result = {
    saved: keyed.size,
    created: added.length,
    skipped: items.length - keyed.size,
    added,
    changed,
    removed: gone.map((e) => entityItem(e.value, e.mine, stageOf(type, e.stage))),
    invalid,
  };
  return { appId, app: app.title, result, events, released };
}

/** Entities data.read gives at most, before `where` and `limit`. */
const READ_MAX = 5000;

/**
 * data.read (M30): entities of a type of the pipeline's App, as items with the user's fields, filtered by `where` (data.filter's
 * conditions), ordered by `sort` ("-salary", "@firstSeen"), capped by `limit`.
 */
export class ReadStep implements StepExecutor {
  readonly type = "data.read";

  constructor(
    private readonly prisma: PrismaClient,
    /** M57: seals a credential field's id as a handle; without it the field is left out. */
    private readonly vault?: CredentialVault,
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const {
      type: typeName,
      where,
      sort,
      limit,
      removed,
      stageDates,
    } = input as { type: string; where?: Condition[]; sort?: string; limit: number; removed: boolean; stageDates: boolean };
    const own = await pipelineApp(this.prisma, context, typeName);
    // M66: another App's type this App uses: read where it is kept, only its declared fields.
    const use = Object.hasOwn(own.app.uses ?? {}, typeName) ? own.app.uses![typeName] : undefined;
    if (use) return this.readUse(context, own, typeName, use, { where, sort, limit, removed });
    const { appId } = own;
    const type = Object.hasOwn(own.app.types, typeName) ? own.app.types[typeName] : undefined;
    if (!type) throw new Error(`"${own.app.title}" has no type "${typeName}"`);
    // M74-T5b1: its type's id, as the App keeps it. M74-T5c: only while the version's are still them.
    const ids = await appTypes.ids(this.prisma, { userId: context.userId }, { kind: "app", id: appId }, context.typeIds);
    const typeId = ids.tryType(typeName);
    const rows = typeId === null ? [] : await dataItems.list(this.prisma, { userId: context.userId }, { typeId }, { removed, order: "firstSeen", take: READ_MAX });
    // M52: an encrypted field as its sealed value (a handle), only when it is this entity's.
    const sealed = encryptedFields(type);
    const credentials = credentialFields(type);
    const entities = rows.map((row) => ({
      row,
      item: this.withCredentials(
        // M74-T5b3: where each belongs, by its type's and field's ids.
        inPlace(withTextLists(type, entityItem(row.value, row.mine, stageOf(type, row.stage))), sealed, (field) =>
          sealedAt({ ...ids.field(typeName, field), key: row.key }),
        ),
        credentials,
        (field) => credentialAt({ ...ids.field(typeName, field), key: row.key }),
      ),
    }));
    // M71: when each first reached each stage (an outcome: an interview that ended in a rejection was still one).
    // Only of those it has now: a removed stage's dates stay on the entity (M72-T7e).
    const states = type.stages?.states ?? [];
    if (stageDates && type.stages) {
      for (const { row, item } of entities) item["@stages"] = Object.fromEntries(Object.entries(row.stageDates).filter(([state]) => states.includes(state)));
    }
    return narrowed(entities, type, { where, sort, limit });
  }

  /**
   * M66: a use read from the App chosen for it: its entities with only the declared fields (none encrypted, a
   * credential or a file: such a type doesn't fit), filtered and sorted on them as the App's own are.
   */
  private async readUse(
    context: StepContext,
    own: { appId: string; app: AppDefinition },
    name: string,
    use: AppUse,
    query: { where?: Condition[]; sort?: string; limit: number; removed: boolean },
  ): Promise<unknown> {
    const used = await usedType(this.prisma, context, own.appId, own.app, name, use);
    if (!used) return { items: [], count: 0 };
    const { typeId, type } = used;
    const rows = await dataItems.list(this.prisma, { userId: context.userId }, { typeId }, { removed: query.removed, order: "firstSeen", take: READ_MAX });
    const entities = rows.map((row) => ({ row, item: declaredOnly(withTextLists(type, entityItem(row.value, row.mine, stageOf(type, row.stage))), use.fields) }));
    return narrowed(entities, type, query);
  }

  /**
   * M57: a credential field as a handle to it: its id sealed where it belongs, so only the worker opens it, and only
   * as a request sends it to a host the credential allows. Never its secret: that stays in the vault.
   */
  private withCredentials(
    item: Record<string, unknown>,
    fields: readonly string[],
    at: (field: string) => string,
  ): Record<string, unknown> {
    for (const field of fields) {
      const id = item[field];
      if (typeof id === "string" && this.vault) item[field] = this.vault.sealFor(at(field), id);
      else delete item[field];
    }
    return item;
  }
}

/** data.read's `where`, `sort` and `limit` over the entities read; `count` before the limit. */
function narrowed(
  read: { row: { firstSeenAt: Date; lastSeenAt: Date }; item: Item }[],
  type: DataType,
  query: { where?: Condition[]; sort?: string; limit: number },
): { items: Item[]; count: number } {
  // M65: a list of text matches its values without case unless it is caseSensitive (a tag "Home" is "home").
  const caseless = caselessFields(type);
  const entities = query.where ? read.filter(({ item }) => matchesAll(item, query.where!, { caseless })) : [...read];
  if (query.sort) {
    const by = query.sort.replace(/^-/, "");
    const desc = query.sort.startsWith("-");
    const valueOf = (e: (typeof entities)[number]): unknown =>
      by === "@firstSeen" ? e.row.firstSeenAt.toISOString() : by === "@lastSeen" ? e.row.lastSeenAt.toISOString() : valueAt(e.item, by);
    entities.sort((a, b) => order(valueOf(a), valueOf(b), desc));
  }
  return { items: entities.slice(0, query.limit).map((e) => e.item), count: entities.length };
}

/** Numbers as numbers, the rest as text; a missing value last either way. */
function order(a: unknown, b: unknown, desc: boolean): number {
  const missing = (v: unknown) => v === undefined || v === null || v === "";
  if (missing(a) || missing(b)) return missing(a) === missing(b) ? 0 : missing(a) ? 1 : -1;
  const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  const result = typeof a === "number" && typeof b === "number" ? a - b : text(a).localeCompare(text(b));
  return desc ? -result : result;
}

/** M46: one file field of an item attached: its reference, or null when it isn't one file.keep kept for it. */
async function attachOne(prisma: Db, owner: { userId: string }, where: { ids: AppPartIds; type: string; key: string }, value: Item, field: string): Promise<unknown> {
  try {
    const attached = await attachFiles(prisma, owner, where, { [field]: (value[field] as { id?: string })?.id ?? null }, [field], () => {
      throw new Refused();
    });
    if (!attached[field]) return null;
    value[field] = attached[field];
    return attached[field];
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}

class Refused extends Error {}

/** A dry run attaches nothing: a reference is shown as it came; without the App's files, none is taken. */
function dryFile(value: Item, field: string, filesRoot: string | undefined): unknown {
  if (!filesRoot) return null;
  return fileRefId(value[field]) ? value[field] : null;
}
