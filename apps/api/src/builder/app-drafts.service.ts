import { apps as appResources, pipelines as pipelineResources, Prisma, StormSystemAppError, type AppDraft, type AppDraftVersion } from "@realentity/storm-db";
import {
  checkAppSource,
  definitionToSource,
  freePipelineAcronyms,
  appAcronym,
  pipelineAcronym,
  readAppSource,
  setAppProperty,
  type AppDefinition,
  type AppDraftConflictView,
  type AppDraftIds,
  type AppDraftStatus,
  type AppDraftSummaryView,
  type AppDraftView,
  type AppSaveRefusal,
  type AppUsedByView,
  type BuilderCheckView,
  type CompiledDefinition,
  type CompileIssue,
  type DraftPipeline,
  type SaveAppDraftRequest,
} from "@realentity/storm-shared";
import { diffApps, diffDefinitions } from "@realentity/storm-steps";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { appOf } from "../apps/app-pipelines";
import { SAVE_MS, savingApp } from "../apps/app-lock";
import { AppsService } from "../apps/apps.service";
import { PrismaService } from "../database/prisma.service";
import { PipelinesService } from "../pipelines/pipelines.service";

/** An open draft at its latest version, as the builder changes it and Save applies it: a saved App's under its name now. */
export interface OpenDraft {
  draftId: string;
  name: string;
  appId: string | null;
  baseVersionId: string | null;
  version: number;
  source: string;
  pipelines: SavedPipelineOf[];
  /** The builder's message that made its latest version; null: made by hand. */
  messageId: string | null;
}

/** A draft's pipeline with the saved pipeline it changes, by id (M72-T10); null: a new one. */
export type SavedPipelineOf = DraftPipeline & { pipelineId: string | null };

/**
 * What a chat proposed for an App: the App as written and its new or changed pipelines, each whole; M72-T10: what it is
 * a version of, by id (the App, the draft, the saved pipelines its pipelines change), whatever they are called in it.
 */
export interface DraftChange {
  ids: AppDraftIds;
  appSource: string;
  pipelines: CompiledDefinition[];
  summary: string | null;
}

/** What Save would write, whole: the saved App it changes, by id (null: a new one). */
type Whole = Pick<OpenDraft, "appId" | "source" | "pipelines">;

/**
 * M74-T2c2: a draft's App and pipelines as Save writes them: each new pipeline under an acronym free among the user's
 * (`saved`), what names it following; one the draft changes keeps its own. The App as written when nothing follows.
 */
function freedSources(
  whole: Whole,
  app: AppDefinition,
  acronym: string,
  saved: readonly { pipelineId: string; acronym: string }[],
): { app: string; pipelines: string[] } {
  // One the draft changes keeps its acronym (its text may leave it out): written in, and kept (M74-T2c3: by it).
  const own = (p: Whole["pipelines"][number]) => (p.pipelineId ? saved.find((s) => s.pipelineId === p.pipelineId) : undefined);
  const pipelines = whole.pipelines.map((p) => definitionToSource({ ...p.definition, acronym: own(p)?.acronym ?? p.definition.acronym }));
  // Its App's acronym written in, for what names its pipelines as `app/pipeline` (a text may leave it out).
  const appSource = app.acronym === acronym ? whole.source : setAppProperty(whole.source, "acronym", acronym);
  const kept = new Set(whole.pipelines.flatMap((p) => (own(p) ? [`${acronym}/${own(p)!.acronym}`] : [])));
  const documents = [
    { kind: "app" as const, name: app.title, source: appSource, line: 1 },
    ...whole.pipelines.map((p, i) => ({ kind: "pipeline" as const, name: p.definition.title, source: pipelines[i], line: 1 })),
  ];
  const sources = freePipelineAcronyms(documents, saved.map((s) => s.acronym), kept);
  return { app: sources[0] === appSource ? whole.source : sources[0], pipelines: sources.slice(1) };
}

/** A draft saved: its App, and (M75-T5) each of its pipelines by the acronym the draft gives it. */
export interface SavedDraft {
  appId: string;
  pipelines: Record<string, string>;
}

/**
 * M72-T4: a draft checked whole against what is saved now, nothing written: what Save refuses, and what it asks about
 * first. The one check of Save and of the builder's `check`, so they agree.
 */
interface WholeCheck {
  /** The saved App it changes; null: a new one. */
  existing: { appId: string; definition: AppDefinition } | null;
  /** Whether Save makes a version of the App. */
  appChanges: boolean;
  /** M74-T2c2: the App's text as Save writes it: its buttons naming its pipelines by the acronyms they are saved with. */
  appSource: string;
  /**
   * Its pipelines as Save writes them: a new one (no id), the next version of one, or nothing (not changed). M75-T5:
   * each by the acronym the draft gives it (`drafted`), before a free one is found for it.
   */
  writes: { name: string; drafted: string; source: string; pipelineId: string | null; changed: boolean }[];
  /** Its pipelines that don't compile against its App. */
  compile: CompileIssue[];
  /** Names that are another App's pipeline, and commands another pipeline has. */
  taken: string[];
  /** What the App's own save refuses: its other pipelines that would break, encrypted values it would leave. */
  refusal: AppSaveRefusal | null;
  changedSince: string[];
  usedBy: AppUsedByView[];
}

type Db = Prisma.TransactionClient | PrismaService["client"];

/**
 * M72-T2: App drafts (docs/design.md §2.1): one open draft per saved App, by its id, each change a version of it, from
 * any chat about the App; a new App's is its chat's (M72-T10: by its id, never by a name). Save applies the latest
 * version whole, after saying what changed in the saved App since the draft began. Nothing here is ever deleted: a
 * draft saved or discarded is kept.
 */
@Injectable()
export class AppDraftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly apps: AppsService,
    private readonly pipelines: PipelinesService,
  ) {}

  /** The open draft a chat works on: its own, else its App's. */
  async ofChat(userId: string, chat: { appDraftId: string | null; appId: string | null }): Promise<OpenDraft | null> {
    const own = chat.appDraftId ? await this.prisma.client.appDraft.findFirst({ where: { appDraftId: chat.appDraftId, userId, status: "open" } }) : null;
    const draft = own ?? (chat.appId ? await this.prisma.client.appDraft.findFirst({ where: { appId: chat.appId, userId, status: "open" } }) : null);
    return draft && this.latest(this.prisma.client, draft);
  }

  /** The open draft of a saved App, by its id. */
  async ofApp(userId: string, appId: string): Promise<OpenDraft | null> {
    const draft = await this.prisma.client.appDraft.findFirst({ where: { appId, userId, status: "open" } });
    return draft && this.latest(this.prisma.client, draft);
  }

  /** The draft a message of a chat made a version of; null: none (a proposal from before drafts). */
  async ofMessage(userId: string, messageId: string): Promise<(OpenDraft & { status: AppDraftStatus }) | null> {
    const version = await this.prisma.client.appDraftVersion.findFirst({ where: { builderMessageId: messageId }, orderBy: { version: "desc" } });
    const draft = version && (await this.prisma.client.appDraft.findFirst({ where: { appDraftId: version.appDraftId, userId } }));
    const latest = draft && (await this.latest(this.prisma.client, draft));
    return latest && { ...latest, status: draft.status as AppDraftStatus };
  }

  /** M74-T7c: a draft at its latest version, open or not, with how it stands; null: it has none yet. */
  async latestOf(userId: string, draftId: string): Promise<(OpenDraft & { status: AppDraftStatus }) | null> {
    const draft = await this.find(userId, draftId);
    const latest = await this.latest(this.prisma.client, draft);
    return latest && { ...latest, status: draft.status as AppDraftStatus };
  }

  /**
   * A change a chat proposed, as the next version of the draft it is a version of (M72-T10: by id), else of its App's
   * open draft, else of a new one; the chat works on that draft from now on. Each pipeline keeps the version it changes:
   * the one it had in the draft, else the saved pipeline's. In the transaction that stores the chat's message.
   */
  async record(tx: Prisma.TransactionClient, userId: string, chatId: string, messageId: string | null, change: DraftChange): Promise<string> {
    let draft = await this.draftOf(tx, userId, change.ids);
    if (!draft) {
      const app = change.ids.appId ? await appResources.tryGet(tx, { userId }, { kind: "app", id: change.ids.appId }) : null;
      if (app?.kind === "SYSTEM") throw new StormSystemAppError(app.name, "edited");
      if (change.ids.appId && !app?.currentVersionId) throw new NotFoundException();
      const name = app?.name ?? readAppSource(change.appSource).title;
      draft = await tx.appDraft.create({ data: { userId, appId: app?.appId ?? null, name, baseVersionId: app?.currentVersionId ?? null } });
    }
    const before = await this.latest(tx, draft);
    const pipelines = await this.withBases(tx, userId, before, change);
    await tx.appDraftVersion.create({
      data: {
        appDraftId: draft.appDraftId,
        version: (before?.version ?? 0) + 1,
        source: change.appSource,
        pipelines: pipelines as unknown as Prisma.InputJsonValue,
        summary: change.summary,
        builderChatId: chatId,
        builderMessageId: messageId,
      },
    });
    // A new version is a change of the draft: listed first.
    await tx.appDraft.update({ where: { appDraftId: draft.appDraftId }, data: { dateUpdated: new Date() } });
    await tx.builderChat.update({ where: { builderChatId: chatId }, data: { appDraftId: draft.appDraftId } });
    return draft.appDraftId;
  }

  /** The user's open drafts, the latest changed first. */
  async list(userId: string): Promise<AppDraftSummaryView[]> {
    const drafts = await this.prisma.client.appDraft.findMany({ where: { userId, status: "open" }, orderBy: { dateUpdated: "desc" } });
    return Promise.all(drafts.map(async (d) => this.summary(d, await this.latest(this.prisma.client, d))));
  }

  async get(userId: string, draftId: string): Promise<AppDraftView> {
    const draft = await this.find(userId, draftId);
    const latest = await this.latest(this.prisma.client, draft);
    const row = await this.prisma.client.appDraftVersion.findFirst({ where: { appDraftId: draftId }, orderBy: { version: "desc" } });
    // Only Restore begins a draft without a chat: what it left out is said until the draft is saved, whatever changed since.
    const first = await this.prisma.client.appDraftVersion.findFirst({ where: { appDraftId: draftId, version: 1, builderChatId: null } });
    return {
      ...(await this.summary(draft, latest)),
      source: latest?.source ?? "",
      summary: row?.summary ?? null,
      restored: first?.summary ?? null,
      pipelineSources: (latest?.pipelines ?? []).map((p) => ({ name: p.definition.title, source: definitionToSource(p.definition), isNew: p.baseVersionId === null })),
    };
  }

  /**
   * A change made by hand (in the designer): the App as written, as the draft's next version, its pipelines as they
   * are in it. Only an App that holds, and under the draft's name (a saved App's name now): a new App's is found by it.
   */
  async addVersion(userId: string, draftId: string, source: string): Promise<void> {
    const draft = await this.find(userId, draftId);
    if (draft.status !== "open") throw new ConflictException(`This draft was ${draft.status}`);
    const { definition, errors } = checkAppSource(source);
    if (!definition) throw new BadRequestException({ message: "The App doesn't hold together", errors });
    const before = await this.latest(this.prisma.client, draft);
    const name = before?.name ?? draft.name;
    if (definition.title !== name) throw new BadRequestException(`A draft keeps its App's name ("${name}"): rename the App once it is saved`);
    await this.prisma.client.$transaction([
      this.prisma.client.appDraftVersion.create({
        data: {
          appDraftId: draftId,
          version: (before?.version ?? 0) + 1,
          source,
          pipelines: (before?.pipelines ?? []) as unknown as Prisma.InputJsonValue,
          summary: "Changed in the designer",
        },
      }),
      this.prisma.client.appDraft.update({ where: { appDraftId: draftId }, data: { dateUpdated: new Date() } }),
    ]);
  }

  /** Discarded: no longer open, and kept (never deleted). The App, saved or not, is as it was. */
  async discard(userId: string, draftId: string): Promise<void> {
    const draft = await this.find(userId, draftId);
    if (draft.status !== "open") throw new ConflictException(`This draft was ${draft.status}`);
    await this.prisma.client.appDraft.update({ where: { appDraftId: draftId }, data: { status: "discarded" } });
  }

  /**
   * Saves the draft's latest version: the App (new, or its next version when it changed), then each pipeline (new, or
   * its next version when it changed), all in one transaction: saved whole or, on a refusal or a failure, not at all,
   * the draft still open. Asked first, with what it is about: the saved App or a pipeline changed since the draft began
   * (`overChanges` saves over that), and other Apps' uses it would no longer fit (`breakUses`, M72-T4). Refused when
   * the App's saved data doesn't allow it (M72-T7e). M75-T5: with each pipeline's id, by the acronym the draft gives it.
   */
  save(userId: string, draftId: string, request: SaveAppDraftRequest, chatId: string | null): Promise<SavedDraft> {
    return this.prisma.transaction(() => this.saveWhole(userId, draftId, request, chatId), SAVE_MS);
  }

  private async saveWhole(userId: string, draftId: string, answers: SaveAppDraftRequest, chatId: string | null): Promise<SavedDraft> {
    // Claimed first, only while it is open: a second Save waits here for the first, then finds it saved.
    const claimed = await this.prisma.client.appDraft.updateMany({ where: { appDraftId: draftId, userId, status: "open" }, data: { status: "saved" } });
    const draft = await this.find(userId, draftId);
    if (claimed.count === 0) throw new ConflictException(`This draft was ${draft.status}`);
    const latest = await this.latest(this.prisma.client, draft);
    if (!latest) throw new ConflictException("This draft has nothing in it yet");

    // M72-T7: the saved App to itself before it is compared, so nothing is saved over a change not asked about.
    if (latest.appId) return savingApp(this.prisma, userId, latest.appId, () => this.saveLatest(userId, draft, latest, answers, chatId));
    return this.saveLatest(userId, draft, latest, answers, chatId);
  }

  private async saveLatest(
    userId: string,
    draft: AppDraft,
    latest: OpenDraft,
    { overChanges, breakUses }: SaveAppDraftRequest,
    chatId: string | null,
  ): Promise<SavedDraft> {
    const checked = await this.checkWhole(userId, draft, latest);
    const changedSince = overChanges ? [] : checked.changedSince;
    const usedBy = breakUses ? [] : checked.usedBy;
    if (changedSince.length > 0) throw asks(latest.name, changedSince, usedBy);
    if (checked.compile.length > 0) throw new BadRequestException({ message: "The draft no longer compiles", errors: checked.compile });
    if (checked.taken.length > 0) throw new ConflictException(`${checked.taken.join("; ")}. Nothing was saved`);
    if (checked.refusal) throw new ConflictException(checked.refusal);
    if (usedBy.length > 0) throw asks(latest.name, [], usedBy);

    // M74-T2c3: the saved ones it changes, by id: titles may repeat.
    const replaced = latest.pipelines.flatMap((p) => (p.pipelineId ? [p.pipelineId] : []));
    let appId = checked.existing?.appId ?? null;
    if (!appId) appId = (await this.apps.create(userId, checked.appSource)).appId;
    // Its other pipelines and its data were checked against it, and are again there; the draft's next versions follow.
    else if (checked.appChanges) await this.apps.save(userId, appId, checked.appSource, { savedWith: replaced, keep: true });
    // M72-T10: in this App, by its id; what they name of each other bound among themselves once all are saved.
    const saved: string[] = [];
    const pipelines: Record<string, string> = {};
    for (const { drafted, source, pipelineId, changed } of checked.writes) {
      // A save of several asks nothing: what it would ask is kept as held, and said in the version (decided 2026-12-04).
      const options = { builderChatId: chatId ?? undefined, app: appId, keep: true };
      const id = pipelineId ?? (await this.pipelines.create(userId, source, options)).pipelineId;
      if (pipelineId && changed) await this.pipelines.addVersion(userId, pipelineId, source, options);
      saved.push(id);
      pipelines[drafted] = id;
    }
    await this.apps.bindWithin(userId, appId, saved);
    await this.prisma.client.appDraft.update({ where: { appDraftId: draft.appDraftId }, data: { appId } });
    return { appId, pipelines };
  }

  /**
   * M72-T4: what a chat changed, as the next version of its App's draft would be, checked as Save checks it: what Save
   * would refuse (errors) and what it would ask about (warnings). Nothing is written or run.
   */
  async check(userId: string, change: Omit<DraftChange, "summary">): Promise<BuilderCheckView> {
    const draft = await this.draftOf(this.prisma.client, userId, change.ids);
    const before = draft && (await this.latest(this.prisma.client, draft));
    const pipelines = await this.withBases(this.prisma.client, userId, before, change);
    const checked = await this.checkWhole(userId, draft, { appId: draft?.appId ?? change.ids.appId, source: change.appSource, pipelines });
    const { refusal } = checked;
    return {
      errors: [
        ...checked.compile,
        ...checked.taken.map((message) => ({ path: "", message })),
        ...(refusal ? (refusal.errors.length > 0 ? refusal.errors.map(({ path, message }) => ({ path, message })) : [{ path: "", message: refusal.message }]) : []),
      ],
      warnings: [
        ...checked.changedSince.map((line) => `Changed since this draft began: ${line}`),
        ...checked.usedBy.map((u) => `"${u.app}" reads its ${u.typeTitle} (${u.fields.join(", ")}): ${u.problems?.join("; ")}`),
      ],
    };
  }

  /**
   * The whole draft against what is saved now (`draft` null: one that begins now). Reads only. M72-T10: its App and its
   * pipelines are the saved ones by id; a name another App or pipeline has is refused, never taken for it.
   */
  private async checkWhole(userId: string, draft: AppDraft | null, whole: Whole): Promise<WholeCheck> {
    const app = readAppSource(whole.source);
    const appId = whole.appId;
    const existing = appId ? await this.apps.byId(userId, appId) : null;
    // M74-T2c1: the App's acronym, as saved (a new one's as its text has it or its title proposes): what its pipelines name.
    const acronym = existing?.definition.acronym ?? appAcronym(app);
    const ids = whole.pipelines.flatMap((p) => (p.pipelineId ? [p.pipelineId] : []));
    // The saved ones it changes. M74-T2c1: titles may repeat, so another one with the same title is no conflict.
    const pipelines = await pipelineResources.list(this.prisma.client, { userId }, { where: { currentVersionId: { not: null }, pipelineId: { in: ids } } });
    const versions = await pipelineResources.versions.list(this.prisma.client, { userId }, { where: { pipelineVersionId: { in: pipelines.map((p) => p.currentVersionId!) } } });
    const apps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, name: true, acronym: true } });

    const writes: WholeCheck["writes"] = [];
    const compile: CompileIssue[] = [];
    const taken: string[] = [];
    // M74-T2c1: an acronym its text asks for that another App or pipeline of the user's has: Save refuses it.
    const otherApp = !existing && app.acronym !== undefined ? apps.find((a) => a.acronym === app.acronym) : undefined;
    if (otherApp) taken.push(`"${app.acronym}" is the acronym of another App of yours ("${otherApp.name}"): give this one another, or leave it out`);
    const asked = whole.pipelines.filter((p) => !p.pipelineId && p.definition.acronym !== undefined);
    const acronyms = await pipelineResources.list(this.prisma.client, { userId }, { select: { pipelineId: true, acronym: true, name: true } });
    for (const { definition } of asked) {
      const other = acronyms.find((p) => p.acronym === definition.acronym);
      if (other) taken.push(`"${definition.acronym}" is the acronym of another pipeline of yours ("${other.name}"): give this one another, or leave it out`);
    }
    // M74-T2c2: a pipeline's acronym is free among all the user's: a new one whose text leaves it out, and whose title
    // proposes one that is taken, gets a free one ("sync_2"), and what the draft names it by follows (as an install's).
    const free = freedSources(whole, app, acronym, acronyms);
    for (const [i, { definition: written, pipelineId }] of whole.pipelines.entries()) {
      const source = free.pipelines[i];
      const result = await this.apps.compileWith(source, { ...app, acronym });
      const definition = result.ok ? result.definition : written;
      if (!result.ok) compile.push(...result.errors.map((e) => ({ path: `${definition.title}: ${e.path}`, message: e.message })));
      const pipeline = pipelineId ? pipelines.find((p) => p.pipelineId === pipelineId) : undefined;
      const version = pipeline && versions.find((v) => v.pipelineVersionId === pipeline.currentVersionId);
      if (!pipeline || !version) {
        writes.push({ name: definition.title, drafted: pipelineAcronym(written), source, pipelineId: null, changed: true });
        continue;
      }
      const now = version.definition as unknown as CompiledDefinition;
      // A saved pipeline of another App is another pipeline, though its name is the same: never replaced by this App's.
      const owner = appOf(now, apps);
      if (owner && owner.appId !== appId) {
        taken.push(`"${pipeline.name}" is another pipeline, in "${owner.name}": give this App's another name`);
        continue;
      }
      // A pipeline of this App names it by its acronym (M74-T2c1): one saved before it had one is no new version for that.
      const before = now.refs?.appId && now.refs.appId === appId ? { ...now, app: acronym } : now;
      // M74-T2c1: an acronym the draft's text leaves out is the pipeline's (its save keeps it): no change for that.
      const changed = diffDefinitions(before, { ...definition, acronym: definition.acronym ?? before.acronym }).changes.length > 0;
      // As saved now, the draft's own too: each is saved in turn, so one can't take another's command in the same save.
      const clash = changed ? await this.pipelines.commandTaken(userId, pipeline, definition) : null;
      if (clash) taken.push(clash);
      writes.push({ name: definition.title, drafted: pipelineAcronym(written), source, pipelineId: pipeline.pipelineId, changed });
    }

    // Only what Save changes: an App it leaves as it is breaks nothing.
    // A text that leaves out the acronym keeps the App's (M74-T2c1): no change for that.
    const appChanges = existing !== null && diffApps(existing.definition, { ...app, acronym: app.acronym ?? acronym }).length > 0;
    return {
      existing,
      appChanges,
      appSource: free.app,
      writes,
      compile,
      taken,
      refusal:
        existing && appChanges
          ? await this.apps.refusalOf(userId, { appId: existing.appId, acronym, title: existing.definition.title, definition: existing.definition }, { ...app, acronym }, ids)
          : null,
      changedSince: draft ? await this.changedSince(userId, draft, whole) : [],
      usedBy: existing && appChanges ? await this.apps.usesBrokenBy(userId, existing.appId, app) : [],
    };
  }

  /**
   * Each pipeline with the saved pipeline it changes, by id (M72-T10: the change says which), and the version it
   * changes: the one it had in the draft, else the saved pipeline's current one. A new one has neither.
   */
  private async withBases(db: Db, userId: string, before: OpenDraft | null, change: Pick<DraftChange, "ids" | "pipelines">): Promise<SavedPipelineOf[]> {
    const pipelines: SavedPipelineOf[] = [];
    for (const definition of change.pipelines) {
      // M74-T7b: by its acronym, which a rename keeps.
      const pipelineId = change.ids.pipelines[pipelineAcronym(definition)] ?? null;
      const kept = pipelineId ? before?.pipelines.find((p) => p.pipelineId === pipelineId) : undefined;
      pipelines.push({ definition, pipelineId, baseVersionId: kept ? kept.baseVersionId : await this.savedVersionOf(db, userId, pipelineId) });
    }
    return pipelines;
  }

  /** What changed in the saved App and its pipelines since the draft began, as lines. Not its name: the draft follows it. */
  private async changedSince(userId: string, draft: AppDraft, latest: Whole): Promise<string[]> {
    const lines: string[] = [];
    const appVersion = (id: string | null) => (id ? appResources.versions.tryGet(this.prisma.client, { userId }, id) : Promise.resolve(null));
    const pipelineVersion = (id: string | null) =>
      id ? pipelineResources.versions.tryGet(this.prisma.client, { userId }, id) : Promise.resolve(null);
    const app = draft.appId ? await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: draft.appId }) : null;
    if (app && app.currentVersionId !== draft.baseVersionId) {
      const [base, current] = await Promise.all([appVersion(draft.baseVersionId), appVersion(app.currentVersionId)]);
      const [was, is] = [base && readAppSource(base.source), current && readAppSource(current.source)];
      const changes = was && is ? diffApps({ ...was, title: is.title, acronym: is.acronym }, is) : [];
      const onlyRenamed = was && is && was.title !== is.title && changes.length === 0;
      if (!onlyRenamed) lines.push(...(changes.length > 0 ? changes.map((c) => `the App: ${c}`) : ["the App was saved again"]));
    }
    // A name taken since, by another App or pipeline, is refused by the check: not asked about here.
    for (const { definition, baseVersionId, pipelineId } of latest.pipelines) {
      if (!pipelineId || !baseVersionId) continue;
      const now = await this.savedVersionOf(this.prisma.client, userId, pipelineId);
      if (now === baseVersionId) continue;
      const [base, current] = await Promise.all([pipelineVersion(baseVersionId), pipelineVersion(now)]);
      if (!current) {
        lines.push(`"${definition.title}" was deleted`);
        continue;
      }
      const summary = base ? diffDefinitions(base.definition as unknown as CompiledDefinition, current.definition as unknown as CompiledDefinition).summary : "";
      lines.push(...(summary ? summary.split("\n").filter(Boolean).map((l) => `"${definition.title}": ${l}`) : [`"${definition.title}" was saved again`]));
    }
    return lines;
  }

  /**
   * M72-T10: the open draft a change is a version of, by id: the one it names while it is open and of the same App,
   * else its saved App's; null: a draft begins (a new App's never shares one by its name).
   */
  private async draftOf(db: Db, userId: string, ids: AppDraftIds): Promise<AppDraft | null> {
    const named = ids.draftId ? await db.appDraft.findFirst({ where: { appDraftId: ids.draftId, userId, status: "open" } }) : null;
    if (named && named.appId === ids.appId) return named;
    return ids.appId ? db.appDraft.findFirst({ where: { appId: ids.appId, userId, status: "open" } }) : null;
  }

  /** The current version of the user's saved pipeline of that id; null: none (or no id). */
  private async savedVersionOf(db: Db, userId: string, pipelineId: string | null): Promise<string | null> {
    const pipeline = pipelineId ? await pipelineResources.tryGet(db, { userId }, { kind: "pipeline", id: pipelineId }) : null;
    return pipeline?.currentVersionId ?? null;
  }

  /**
   * The draft at its latest version. A saved App's has the App's name as it is now, in its YAML and its pipelines too
   * (a rename is followed, as pipelines follow it, M39); what is stored stays as it was written.
   */
  private async latest(db: Db, draft: AppDraft): Promise<OpenDraft | null> {
    const stored: AppDraftVersion | null = await db.appDraftVersion.findFirst({ where: { appDraftId: draft.appDraftId }, orderBy: { version: "desc" } });
    if (!stored) return null;
    const owner = { userId: draft.userId };
    const app = draft.appId ? await appResources.tryGet(db, owner, { kind: "app", id: draft.appId }, { select: { name: true } }) : null;
    // It follows its App's rename while it keeps the name it began with; one renamed in it keeps that (M72-T10).
    const base = draft.baseVersionId ? await appResources.versions.tryGet(db, owner, draft.baseVersionId, { select: { source: true } }) : null;
    const renamedHere = base !== null && readAppSource(base.source).title !== readAppSource(stored.source).title;
    const version = app && !renamedHere ? underName(stored, app.name) : stored;
    const pipelines: SavedPipelineOf[] = [];
    for (const p of version.pipelines as unknown as DraftPipeline[]) {
      // Before M72-T10, the saved pipeline it changes is its base version's.
      const base = p.pipelineId === undefined && p.baseVersionId ? await pipelineResources.versions.tryGet(db, owner, p.baseVersionId) : null;
      pipelines.push({ ...p, pipelineId: p.pipelineId ?? base?.pipelineId ?? null });
    }
    return {
      draftId: draft.appDraftId,
      name: readAppSource(version.source).title,
      appId: draft.appId,
      baseVersionId: draft.baseVersionId,
      version: version.version,
      source: version.source,
      pipelines,
      messageId: version.builderMessageId,
    };
  }

  private async find(userId: string, draftId: string): Promise<AppDraft> {
    const draft = await this.prisma.client.appDraft.findFirst({ where: { appDraftId: draftId, userId } });
    if (!draft) throw new NotFoundException();
    return draft;
  }

  private async summary(draft: AppDraft, latest: OpenDraft | null): Promise<AppDraftSummaryView> {
    const chats = await this.prisma.client.builderChat.findMany({ where: { appDraftId: draft.appDraftId }, orderBy: { dateUpdated: "desc" }, select: { builderChatId: true } });
    return {
      draftId: draft.appDraftId,
      name: latest?.name ?? draft.name,
      appId: draft.appId,
      status: draft.status as AppDraftStatus,
      version: latest?.version ?? 0,
      pipelines: (latest?.pipelines ?? []).map((p) => p.definition.title),
      chatIds: chats.map((c) => c.builderChatId),
      dateUpdated: draft.dateUpdated.toISOString(),
    };
  }
}

/** What Save asks first, all at once. */
function asks(name: string, changedSince: string[], usedBy: AppUsedByView[]): ConflictException {
  const replaced = `"${name}" changed since this draft began: saving it replaces those changes`;
  const broken = `Other Apps read what saving "${name}" changes: each of these will need its data chosen again (or its App changed)`;
  const message = [...(changedSince.length > 0 ? [replaced] : []), ...(usedBy.length > 0 ? [broken] : [])].join(". ");
  return new ConflictException({ message, changedSince, usedBy } satisfies AppDraftConflictView);
}

/**
 * A draft's version with its App under this title; as it is when that is its title. Its pipelines name the App by its
 * acronym (M74-T2c1), which a rename doesn't change.
 */
function underName(version: AppDraftVersion, name: string): AppDraftVersion {
  if (readAppSource(version.source).title === name) return version;
  return { ...version, source: setAppProperty(version.source, "title", name) };
}
