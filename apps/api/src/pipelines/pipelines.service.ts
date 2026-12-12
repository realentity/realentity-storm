import { pipelineCost } from "../runs/run-costs";
import {
  apps as appResources,
  examples as exampleResources,
  googleAccounts as googleAccountResources,
  pipelines as pipelineResources,
  Prisma,
  StormSystemAppError,
  type PipelineVersion,
} from "@realentity/storm-db";
import { JobQueue } from "@realentity/storm-queue";
import {
  acronymTakenProblem,
  emptySlots,
  canonicalJson,
  definitionToSource,
  namedPipelines,
  editAppSource,
  readAppSource,
  type CompiledDefinition,
  type CompiledPolicy,
  type CompilePipelineResponse,
  type CompileIssue,
  type CompileResult,
  type DryRunPipelineResponse,
  type PipelineDetailView,
  type PipelineSummaryView,
  type PipelineVersionSummaryView,
  type PipelineVersionView,
  type ReferenceBindings,
  type ReferenceConflictView,
  type ReferenceQuestionView,
  type UpdatePipelineRequest,
} from "@realentity/storm-shared";
import { diffDefinitions } from "@realentity/storm-steps";
import { parse as parseYaml } from "yaml";
import { BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { appOf, pipelinesByApp } from "../apps/app-pipelines";
import { boundChanges, keptAsHeld } from "../apps/pipeline-refs";
import { holdPipeline, savingApp, savingApps } from "../apps/app-lock";
import { AppsService } from "../apps/apps.service";
import { keepSavePoint } from "../apps/save-points";
import { ControlsService } from "../controls/controls.service";
import { PrismaService } from "../database/prisma.service";
import { lastRuns } from "../runs/last-runs";
import { RunsService } from "../runs/runs.service";
import { TelegramCommands } from "../telegram/telegram-commands";
import { BindingsService } from "../bindings/bindings.service";

type Compiled = Extract<CompileResult, { ok: true }>;

type Tx = Prisma.TransactionClient;

const SAVED_MEANWHILE = "Another version was saved at the same time; reload and try again";

/**
 * How a source is saved: `builderChatId`, the builder chat it came from (docs/design.md §2.1), kept with the version;
 * and (M72-T10) its references as chosen by id: `app` (null: none), else the one it is in; `pipelines`, by the name in
 * the text, else as it holds them.
 */
export interface SaveOptions extends ReferenceBindings {
  builderChatId?: string;
  /** M72-T10: a save of several (Save all, an import): the pipelines it names that would be asked are kept as held. */
  keep?: boolean;
}

/**
 * Pipelines and their versions (docs/design.md §2.1–2.2). Every save compiles the source; a version stores the compiled
 * definition and policy, which is what runs execute. Saved versions are immutable; changes create a new one.
 * Before saving, a source can be dry-run as the pipeline's draft: one per pipeline, numbered after the latest saved
 * version, never run for real or on a schedule. Saving the draft's source keeps the draft (and its dry runs) as the
 * new version; saving anything else replaces it.
 * A save has the pipeline's App to itself (M72-T7), both Apps when it moves from one to another, so each App's save
 * point has every version saved before it, and it is compiled against the App as it is then.
 */
@Injectable()
export class PipelinesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: JobQueue,
    private readonly runs: RunsService,
    private readonly controls: ControlsService,
    private readonly apps: AppsService,
    private readonly commands: TelegramCommands,
    private readonly bindings: BindingsService,
  ) {}

  /** Compiles without saving, for the review screen; with a pipeline, also the diff against its current version. */
  async compile(userId: string, source: string, pipelineId?: string, bindings: ReferenceBindings = {}): Promise<CompilePipelineResponse> {
    const { result, asked } = await this.compileAsked(userId, source, pipelineId ? await this.heldBy(userId, pipelineId) : undefined, bindings);
    if (result.ok) result.warnings.push(...(await this.calendarWarnings(userId, result.definition)));
    // M72-T10: what saving it asks first.
    if (result.ok) result.warnings.push(...asked.map((q) => ({ path: q.question.reference === "app" ? "app" : "", message: q.message })));
    if (!result.ok || !pipelineId) return { result };
    const current = await this.currentVersion(userId, pipelineId);
    if (!current) return { result };
    const pipeline = await pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId });
    // M74-T2c1: a text that leaves its acronym out keeps it: no change.
    if (pipeline && result.definition.acronym === undefined) result.definition.acronym = pipeline.acronym;
    // M74-T2c2: what refers to it does so by its acronym: a new title changes nothing there.
    return { result, diff: diffDefinitions(current.definition as unknown as CompiledDefinition, result.definition) };
  }

  /**
   * M77-T3a: a new pipeline in a new App of its own, titled as it (an App's title is at most 60 characters), made with it
   * in one transaction: neither is saved without the other. Its text names no App: it is bound to the new one by id.
   */
  async createInNewApp(userId: string, source: string, options: SaveOptions = {}): Promise<PipelineDetailView> {
    const appText = newAppText(source);
    const pipelineId = await this.prisma.transaction(async () => {
      const app = await this.apps.create(userId, appText);
      // Bound by its id: the saved version names it (app:) by its acronym.
      return (await this.create(userId, source, { ...options, app: app.appId })).pipelineId;
    });
    return this.get(userId, pipelineId);
  }

  /**
   * M77-T3a: the first dry run of a new pipeline in a new App of its own: the App is made with its draft (a pipeline is
   * in an App from when it is first kept). One whose draft isn't kept (a text that doesn't compile, a dry run that can't
   * start) takes it away again. A draft discarded later leaves the App, the user's to delete.
   */
  async dryRunInNewApp(userId: string, source: string, stopAfter?: string, bindings: ReferenceBindings = {}): Promise<DryRunPipelineResponse> {
    const appText = newAppText(source);
    const app = await this.apps.create(userId, appText);
    try {
      return await this.dryRun(userId, source, undefined, stopAfter, { ...bindings, app: app.appId });
    } catch (error) {
      // Its draft wasn't kept: nothing is in the App. (Kept, and the run not started: the draft is in it, and it stays.)
      await this.apps.remove(userId, app.appId).catch(() => undefined);
      throw error;
    }
  }

  async create(userId: string, source: string, options: SaveOptions = {}): Promise<PipelineDetailView> {
    const appIds = await this.appsOf(userId, await this.compileHeld(userId, source, undefined, options, options.keep), null);
    const pipelineId = await savingApps(this.prisma, userId, appIds, () => this.createNow(userId, source, appIds, options));
    return this.get(userId, pipelineId);
  }

  private async createNow(userId: string, source: string, appIds: readonly string[], { builderChatId, keep, ...bindings }: SaveOptions): Promise<string> {
    const compiled = await this.compileHeld(userId, source, undefined, bindings, keep);
    await this.savePointsOf(userId, compiled, null, appIds);
    const pipeline = await this.prisma.client.$transaction(async (tx) => {
      const created = await this.newPipeline(tx, userId, compiled);
      const version = await pipelineResources.versions.create(tx, { userId }, { kind: "pipeline", id: created.pipelineId }, {
        version: 1,
        definition: toJson(compiled.definition),
        policy: toJson(compiled.policy),
        builderChatId,
        savedAt: new Date(),
      });
      return pipelineResources.update(tx, { userId }, { kind: "pipeline", id: created.pipelineId }, { currentVersionId: version.pipelineVersionId });
    });
    // M50: a slot one of the user's credentials alone fits is filled; the others wait for the user.
    await this.bindings.fillWhereOneFits(userId, { pipelineId: pipeline.pipelineId }, compiled.definition.needs ?? {});
    return pipeline.pipelineId;
  }

  /** M72-T4: why saving this would be refused (as a pipeline's next version, else as a new one). Read only. */
  async problems(userId: string, source: string, pipelineId?: string): Promise<CompileIssue[]> {
    const pipeline = pipelineId ? await pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId }) : null;
    const { result: compiled, asked } = await this.compileAsked(userId, source, pipeline ? await this.heldBy(userId, pipeline.pipelineId) : undefined);
    if (!compiled.ok) return compiled.errors;
    const changed = pipeline && acronymChanged(compiled.definition, pipeline.acronym);
    // M74-T2c1: a new one whose text asks for an acronym another of the user's pipelines has: its Save refuses it.
    const wanted = pipeline ? undefined : compiled.definition.acronym;
    const taken = wanted === undefined ? null : acronymTakenProblem(wanted, await this.acronymsTaken(userId));
    const clash = pipeline && (await this.commandTaken(userId, pipeline, compiled.definition));
    return [
      ...(changed ? [{ path: "acronym", message: changed }] : []),
      ...(taken ? [{ path: "acronym", message: taken }] : []),
      ...(clash ? [{ path: "trigger", message: clash }] : []),
      // M72-T10: asked first, so not saved as it is.
      ...asked.map((q) => ({ path: q.question.reference === "app" ? "app" : "", message: q.message })),
    ];
  }

  /** M74-T2c1: the acronyms the user's pipelines have (a new one's is free among all of them). */
  private async acronymsTaken(userId: string): Promise<Set<string>> {
    return new Set((await pipelineResources.list(this.prisma.client, { userId }, { select: { acronym: true } })).map((p) => p.acronym));
  }

  /** M49: a pipeline that is on keeps its command only while no other has it: which one does, null when none. */
  async commandTaken(userId: string, pipeline: { pipelineId: string; enabled: boolean }, definition: CompiledDefinition): Promise<string | null> {
    return pipeline.enabled ? this.commands.clash(userId, pipeline.pipelineId, definition) : null;
  }

  /**
   * Saves the next version with a change summary (v1 for a pipeline that only had a draft). Refuses a source that
   * changes nothing.
   */
  async addVersion(userId: string, pipelineId: string, source: string, options: SaveOptions = {}): Promise<PipelineDetailView> {
    const compiled = await this.compileHeld(userId, source, await this.heldBy(userId, pipelineId), options, options.keep);
    const before = await this.currentVersion(userId, pipelineId);
    const appIds = await this.appsOf(userId, compiled, before);
    await savingApps(this.prisma, userId, appIds, () => this.addVersionNow(userId, pipelineId, source, before, appIds, options));
    return this.get(userId, pipelineId);
  }

  private async addVersionNow(
    userId: string,
    pipelineId: string,
    source: string,
    before: PipelineVersion | null,
    appIds: readonly string[],
    { builderChatId, keep, ...bindings }: SaveOptions,
  ): Promise<void> {
    await holdPipeline(this.prisma, userId, pipelineId);
    const compiled = await this.compileHeld(userId, source, await this.heldBy(userId, pipelineId), bindings, keep);
    const pipeline = await pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId });
    if (!pipeline) throw new NotFoundException();
    keepAcronym(compiled.definition, pipeline.acronym);
    const current = await this.currentVersion(userId, pipelineId);
    // Saved by another while this waited: refused, as two saves at once always were.
    if (current?.pipelineVersionId !== before?.pipelineVersionId) throw new ConflictException(SAVED_MEANWHILE);
    const diff = current ? diffDefinitions(current.definition as unknown as CompiledDefinition, compiled.definition) : null;
    // M72-T10: a pipeline chosen otherwise is a change of its own, though the text is the same.
    const bound = current
      ? boundChanges((current.definition as unknown as CompiledDefinition).refs?.pipelines, compiled.definition.refs?.pipelines ?? {}, await this.apps.pipelineTitles(userId))
      : [];
    const summary = diff ? [diff.summary, ...bound, ...compiled.kept].filter(Boolean).join("\n") : null;
    if (diff?.changes.length === 0 && bound.length === 0) throw new UnprocessableEntityException("No changes compared to the current version");
    const clash = await this.commandTaken(userId, pipeline, compiled.definition);
    if (clash) throw new ConflictException(clash);
    await this.savePointsOf(userId, compiled, current, appIds);

    await this.guardConcurrentSave(() =>
      this.prisma.client.$transaction(async (tx) => {
        const draft = await this.draftOf(tx, userId, pipelineId);
        const now = new Date();
        let saved: PipelineVersion;
        if (draft && sameDefinition(draft, compiled)) {
          // What was dry-run is what is saved: the draft and its dry runs become this version.
          saved = await pipelineResources.versions.update(tx, { userId }, draft.pipelineVersionId, {
            savedAt: now,
            changeSummary: summary,
            ...(builderChatId ? { builderChatId } : {}),
          });
        } else {
          if (draft) await this.deleteDraft(tx, userId, draft);
          saved = await pipelineResources.versions.create(tx, { userId }, { kind: "pipeline", id: pipelineId }, {
            version: (current?.version ?? 0) + 1,
            definition: toJson(compiled.definition),
            policy: toJson(compiled.policy),
            changeSummary: summary,
            builderChatId,
            savedAt: now,
          });
        }
        // M74: the App it is in is its current version's.
        await pipelineResources.update(tx, { userId }, { kind: "pipeline", id: pipelineId }, {
          currentVersionId: saved.pipelineVersionId,
          name: compiled.definition.title,
          appId: appIdOf(compiled.definition),
        });
      }),
    );
    // The new version may have another trigger, and other slots: a renamed one keeps its binding (M50-T15).
    await this.prisma.afterCommit(() => this.queue.requestScheduleSync());
    await this.bindings.carryOver(
      { pipelineId },
      (current?.definition as unknown as CompiledDefinition | undefined)?.needs ?? {},
      compiled.definition.needs ?? {},
    );
    await this.bindings.fillWhereOneFits(userId, { pipelineId }, compiled.definition.needs ?? {});
    if (pipeline.enabled) await this.prisma.afterCommit(() => this.commands.sync(userId));
  }

  /**
   * M74: a new pipeline: its title, its acronym (as its text asks, if free; else made from its title, free among all the
   * user's pipelines; never changed after, M74-T2c1: written into its definition) and the App its first version is in.
   */
  private async newPipeline(tx: Prisma.TransactionClient, userId: string, { definition }: Compiled) {
    const created = await pipelineResources.create(tx, { userId }, { name: definition.title, appId: appIdOf(definition) }, definition.acronym);
    definition.acronym = created.acronym;
    return created;
  }

  /** The Apps a save of this is in: the one it goes to, and the one its version now is in. */
  private async appsOf(userId: string, { definition }: Compiled, current: PipelineVersion | null): Promise<string[]> {
    const apps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, name: true } });
    const found = [definition, current?.definition as unknown as CompiledDefinition | undefined].map((d) => appOf(d, apps)?.appId);
    return [...new Set(found.filter((appId) => appId !== undefined))];
  }

  /** Before it is written: their save points, once it turns out that they are the Apps this has to itself. */
  private async savePointsOf(userId: string, compiled: Compiled, current: PipelineVersion | null, held: readonly string[]): Promise<void> {
    const appIds = await this.appsOf(userId, compiled, current);
    if (appIds.some((appId) => !held.includes(appId))) {
      throw new ConflictException("The pipeline's App changed meanwhile. Nothing was saved: try again");
    }
    for (const appId of appIds) await keepSavePoint(this.prisma, userId, appId);
  }

  /**
   * Stores the source as the pipeline's draft (replacing an older draft and its dry runs) and starts a dry run of
   * it. Without a pipeline, creates one that has only this draft until it is saved. M37-T3: with `stopAfter`, the run
   * stops after that step (try up to here).
   */
  async dryRun(userId: string, source: string, pipelineId?: string, stopAfter?: string, bindings: ReferenceBindings = {}): Promise<DryRunPipelineResponse> {
    const compiled = await this.compileHeld(userId, source, pipelineId ? await this.heldBy(userId, pipelineId) : undefined, bindings);
    if (stopAfter !== undefined && !compiled.definition.steps.some((s) => s.id === stopAfter)) {
      throw new BadRequestException(`The pipeline has no step "${stopAfter}"`);
    }
    await this.controls.assertNotPaused(userId);
    const draft = await this.guardConcurrentSave(() =>
      this.prisma.transaction(async () => {
        const tx = this.prisma.client;
        if (pipelineId) await holdPipeline(this.prisma, userId, pipelineId);
        const pipeline = pipelineId
          ? await pipelineResources.tryGet(tx, { userId }, { kind: "pipeline", id: pipelineId })
          : await this.newPipeline(tx, userId, compiled);
        if (!pipeline) throw new NotFoundException();
        keepAcronym(compiled.definition, pipeline.acronym);
        const current = pipeline.currentVersionId ? await pipelineResources.versions.get(tx, { userId }, pipeline.currentVersionId) : null;
        const old = await this.draftOf(tx, userId, pipeline.pipelineId);
        if (old) await this.deleteDraft(tx, userId, old);
        return pipelineResources.versions.create(tx, { userId }, { kind: "pipeline", id: pipeline.pipelineId }, {
          version: (current?.version ?? 0) + 1,
          definition: toJson(compiled.definition),
          policy: toJson(compiled.policy),
          changeSummary: current
            ? diffDefinitions(current.definition as unknown as CompiledDefinition, compiled.definition).summary
            : null,
        });
      }),
    );
    const run = await this.runs.startVersion(userId, draft.pipelineVersionId, true, "manual", undefined, stopAfter);
    return { pipeline: await this.get(userId, draft.pipelineId), run };
  }

  /** Discards the draft and its dry runs; a pipeline that was never saved goes with it. */
  async discardDraft(userId: string, pipelineId: string): Promise<void> {
    await this.prisma.transaction(async () => {
      const tx = this.prisma.client;
      await holdPipeline(this.prisma, userId, pipelineId);
      const pipeline = await pipelineResources.tryGet(tx, { userId }, { kind: "pipeline", id: pipelineId });
      if (!pipeline) throw new NotFoundException();
      const draft = await this.draftOf(tx, userId, pipelineId);
      if (draft) await this.deleteDraft(tx, userId, draft);
      if (!pipeline.currentVersionId) await pipelineResources.delete(tx, { userId }, { kind: "pipeline", id: pipelineId });
    });
  }

  /**
   * Deletes a pipeline: its versions, runs (their steps, proposals and costs), schedule, webhook and the rules and
   * examples only it used. Refused while a run of it is going, or while something starts it by its id (another
   * pipeline's trigger or flow.later, an App's button): those would stop working.
   */
  async remove(userId: string, pipelineId: string): Promise<void> {
    const pipeline = await pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId });
    if (!pipeline) throw new NotFoundException();
    const going = await this.prisma.client.run.count({
      where: { pipelineVersion: { pipelineId }, status: { in: ["QUEUED", "RUNNING", "WAITING_FOR_USER"] } },
    });
    if (going > 0) throw new ConflictException(`A run of "${pipeline.name}" is still going: stop it or let it finish first`);
    const referrers = await this.apps.referrersOf(userId, pipelineId);
    if (referrers.length > 0) {
      throw new ConflictException(
        `${referrers.join(", ")} ${referrers.length === 1 ? "starts" : "start"} "${pipeline.name}": change ${referrers.length === 1 ? "it" : "them"} first`,
      );
    }
    await this.removeAll(userId, [pipelineId], pipeline.enabled);
  }

  /**
   * Uninstalls an App: its pipelines go (as `remove` takes each), then the App with its versions, entities and files.
   * Its own buttons and its pipelines starting each other don't hold it back; a run of one still going, or something
   * outside the App starting one (another App's button, another pipeline), does. All of it or none (M72-T7).
   */
  uninstallApp(userId: string, appId: string): Promise<void> {
    return savingApp(this.prisma, userId, appId, () => this.uninstallNow(userId, appId));
  }

  private async uninstallNow(userId: string, appId: string): Promise<void> {
    const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId });
    if (!app) throw new NotFoundException();
    // M77: before anything goes, not when the App would.
    if (app.kind === "SYSTEM") throw new StormSystemAppError(app.name, "uninstalled");
    const pipelines = (await pipelinesByApp(this.prisma.client, userId)).get(app.appId) ?? [];
    const pipelineIds = pipelines.map((p) => p.pipelineId);
    const going = await this.prisma.client.run.findFirst({
      where: { pipelineVersion: { pipelineId: { in: pipelineIds } }, status: { in: ["QUEUED", "RUNNING", "WAITING_FOR_USER"] } },
      select: { pipelineVersion: { select: { pipeline: { select: { name: true } } } } },
    });
    if (going) throw new ConflictException(`A run of "${going.pipelineVersion.pipeline.name}" is still going: stop it or let it finish first`);
    const outside: string[] = [];
    for (const pipeline of pipelines) {
      const referrers = await this.apps.referrersOf(userId, pipeline.pipelineId, { appId, pipelineIds });
      if (referrers.length > 0) outside.push(`${referrers.join(", ")} ${referrers.length === 1 ? "starts" : "start"} "${pipeline.name}"`);
    }
    if (outside.length > 0) throw new ConflictException(`${outside.join("; ")}: change ${outside.length === 1 ? "it" : "them"} first`);
    await this.removeAll(userId, pipelineIds, pipelines.some((p) => p.enabled));
    await this.apps.remove(userId, appId);
  }

  /** The pipelines with their versions, runs (their steps, proposals and costs), schedules, webhooks, rules and examples. */
  private async removeAll(userId: string, pipelineIds: string[], wereOn: boolean): Promise<void> {
    if (pipelineIds.length === 0) return;
    const pipelineId = { in: pipelineIds };
    await this.prisma.client.$transaction(async (tx) => {
      await tx.run.deleteMany({ where: { pipelineVersion: { pipelineId } } });
      await tx.rule.deleteMany({ where: { userId, pipelineId } });
      await exampleResources.deleteOfPipelines(tx, { userId }, pipelineIds);
      for (const id of pipelineIds) await pipelineResources.delete(tx, { userId }, { kind: "pipeline", id });
    });
    if (wereOn) await this.prisma.afterCommit(() => this.queue.requestScheduleSync());
    if (wereOn) await this.prisma.afterCommit(() => this.commands.sync(userId));
  }

  /** Enabling puts the pipeline on its schedule (the worker syncs pg-boss schedules); disabling takes it off. */
  async update(userId: string, pipelineId: string, body: UpdatePipelineRequest): Promise<PipelineDetailView> {
    if (body.enabled) {
      const pipeline = await pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId });
      if (pipeline && !pipeline.currentVersionId) throw new ConflictException("Save the pipeline before enabling it");
      // M50-T13: not with a slot empty: it would fail at its first run.
      const empty = pipeline?.currentVersionId ? emptySlots(await this.bindings.ofPipeline(userId, pipelineId)) : [];
      if (empty.length > 0) {
        throw new ConflictException(
          `Fill in ${empty.map((s) => `"${s.need.label ?? s.slot}"`).join(", ")} first (its Needs, on its page${empty.some((s) => s.owner === "app") ? " or its App's" : ""})`,
        );
      }
      // M49: its command, if another pipeline that is on doesn't have it.
      const current = pipeline ? await this.currentVersion(userId, pipelineId) : null;
      const clash = current ? await this.commands.clash(userId, pipelineId, current.definition as unknown as CompiledDefinition) : null;
      if (clash) throw new ConflictException(clash);
    }
    const { autoApprove, ...flags } = body;
    let autoApproveVersionId: string | null | undefined;
    if (autoApprove !== undefined) {
      // M54: for the version saved now; a new one starts without it, so what changed is approved before it acts alone.
      const pipeline = await pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId });
      if (autoApprove && pipeline && !pipeline.currentVersionId)
        throw new ConflictException("Save the pipeline before letting it act without asking");
      autoApproveVersionId = autoApprove ? (pipeline?.currentVersionId ?? null) : null;
    }
    if (!(await pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId }))) throw new NotFoundException();
    await pipelineResources.update(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId }, {
      ...flags,
      ...(autoApproveVersionId !== undefined ? { autoApproveVersionId } : {}),
    });
    if (body.enabled !== undefined) await this.queue.requestScheduleSync();
    if (body.enabled !== undefined) await this.commands.sync(userId);
    return this.get(userId, pipelineId);
  }

  async list(userId: string): Promise<PipelineSummaryView[]> {
    const pipelines = await pipelineResources.list(this.prisma.client, { userId }, {
      include: { versions: { where: { savedAt: null }, select: { pipelineVersionId: true, definition: true } } },
      orderBy: { name: "asc" },
    });
    const current = await pipelineResources.versions.list(this.prisma.client, { userId }, {
      where: { pipelineVersionId: { in: pipelines.flatMap((p) => (p.currentVersionId ? [p.currentVersionId] : [])) } },
      select: { pipelineVersionId: true, version: true, definition: true },
    });
    const byId = new Map(current.map((v) => [v.pipelineVersionId, v]));
    const apps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, name: true, acronym: true } });
    const latest = await lastRuns(this.prisma, userId);
    return pipelines.map((p) => {
      const version = byId.get(p.currentVersionId ?? "");
      return { ...summary(p, version?.version ?? null, p.versions.length > 0, itsApp(p.appId, apps)), lastRun: latest.get(p.pipelineId) ?? null };
    });
  }

  async get(userId: string, pipelineId: string): Promise<PipelineDetailView> {
    const pipeline = await pipelineResources.tryGet(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId }, {
      include: { versions: { orderBy: { version: "desc" } } },
    });
    if (!pipeline) throw new NotFoundException();
    const current = pipeline.versions.find((v) => v.pipelineVersionId === pipeline.currentVersionId) ?? null;
    const draft = pipeline.versions.find((v) => !v.savedAt) ?? null;
    const apps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, name: true, acronym: true } });
    return {
      ...summary(pipeline, current?.version ?? null, draft !== null, itsApp(pipeline.appId, apps)),
      current: current ? versionView(current) : null,
      draft: draft ? versionView(draft) : null,
      versions: pipeline.versions.filter((v) => v.savedAt).map(versionSummary),
      cost: await pipelineCost(this.prisma, userId, pipelineId, (current?.definition as CompiledDefinition | undefined) ?? null),
    };
  }

  async getVersion(userId: string, pipelineId: string, version: number): Promise<PipelineVersionView> {
    const row = await pipelineResources.versions.first(this.prisma.client, { userId }, {
      where: { pipelineId, version, savedAt: { not: null } },
    });
    if (!row) throw new NotFoundException();
    return versionView(row);
  }

  /**
   * M72-T10 (references by id): the source compiled with what it refers to held by id, as `compileAsked` holds it;
   * what that asks first refuses the save (409, a selector each), until it is answered in `bindings`.
   */
  private async compileHeld(
    userId: string,
    source: string,
    held: CompiledDefinition | undefined,
    bindings: ReferenceBindings = {},
    keep = false,
  ): Promise<Compiled & { kept: string[] }> {
    const { result, asked, kept } = await this.compileAsked(userId, source, held, bindings, keep);
    if (asked.length > 0) {
      throw new ConflictException({
        message: `${asked.map((q) => q.message).join("; ")}. Nothing was saved`,
        questions: asked.map((q) => q.question),
      } satisfies ReferenceConflictView);
    }
    if (!result.ok) throw new BadRequestException({ message: "The pipeline doesn't compile", errors: result.errors });
    // M77-T3c1: every pipeline is in an App: a text that names none, with none chosen, isn't saved or run.
    if (!result.definition.app) throw new BadRequestException({ message: "The pipeline names no App", errors: [NO_APP] });
    return Object.assign(result, { kept });
  }

  /**
   * M72-T10: the source compiled with its references held by id, and what a save of it would ask first (with `keep`, a
   * save of several: the pipelines it names are kept as held instead, each said in `kept`). Its App: the
   * one chosen (`bindings.app`), else the one it is in (`held`: its current version's, else its draft's), kept under the
   * name that App has now; a text naming another App, or none, is asked (even when it doesn't compile: an App that isn't
   * there any more is chosen in the selector too). With nothing held, the App its text names (decided 2026-12-03):
   * writing it is the choice. The pipelines it names: as `resolvePipelineRefs` holds them.
   */
  private async compileAsked(
    userId: string,
    source: string,
    held: CompiledDefinition | undefined,
    { app, pipelines = {} }: ReferenceBindings = {},
    keep = false,
  ): Promise<{ result: CompileResult; asked: { message: string; question: ReferenceQuestionView }[]; kept: string[] }> {
    const heldRefs = held ? { named: namedPipelines(held), refs: held.refs?.pipelines ?? {} } : null;
    const chosen = app === undefined ? undefined : await this.appChosen(userId, app);
    const result = await this.apps.compileSource(userId, source, chosen, heldRefs, pipelines);
    const asked = result.ok ? [...(result.asked ?? [])] : [];
    let kept: string[] = [];
    if (keep && result.ok && result.definition.refs) {
      const asHeld = keptAsHeld({ pipelines: result.definition.refs.pipelines, questions: asked.splice(0), unbound: [] });
      result.definition.refs.pipelines = asHeld.pipelines;
      kept = asHeld.kept;
    }
    if (app === undefined) {
      const apps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, name: true, acronym: true } });
      const question = appQuestion({ app: result.ok ? result.definition.app : appNamed(source) }, appOf(held, apps), apps);
      if (question) asked.unshift(question);
    }
    return { result, asked, kept };
  }

  /** The App chosen in a selector (M72-T10), by id; null: none. */
  private async appChosen(userId: string, appId: string | null): Promise<{ appId: string; acronym: string } | null> {
    if (appId === null) return null;
    const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId }, { select: { appId: true, acronym: true } });
    if (!app) throw new NotFoundException("That App isn't there");
    return { appId: app.appId, acronym: app.acronym };
  }

  /** What a pipeline's App is held by: its current version, else its draft (one only dry-run). */
  private async heldBy(userId: string, pipelineId: string): Promise<CompiledDefinition | undefined> {
    const found = await pipelineResources.tryCurrent(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId });
    // Not the user's: nothing is held, and what it is for says it isn't there.
    if (!found) return undefined;
    const version = found.pipeline.currentVersionId ? found.version : await this.draftOf(this.prisma.client, userId, pipelineId);
    return version?.definition as unknown as CompiledDefinition | undefined;
  }

  /**
   * M50-T12: one of a pipeline's own slots becomes its App's, filled once for the App's pipelines: the App gets the
   * slot (unless it has it already), the pipeline a version without it, and what filled it goes to the App unless the
   * App's is filled already. Each is saved as its next version, so the App's and the pipeline's history say so.
   */
  async moveSlotToApp(userId: string, pipelineId: string, slot: string): Promise<PipelineDetailView> {
    const current = await this.currentVersion(userId, pipelineId);
    if (!current) throw new NotFoundException();
    const definition = current.definition as unknown as CompiledDefinition;
    if (!Object.hasOwn(definition.needs ?? {}, slot)) throw new NotFoundException(`"${slot}" isn't one of its own slots`);
    // M74-T2c1: the App its version is in, by id.
    const appId = definition.refs?.appId;
    if (!appId) throw new BadRequestException("It isn't in an App");
    // M72-T7: all of it or none, with the App to itself from before it is read.
    return savingApp(this.prisma, userId, appId, () => this.moveSlotNow(userId, pipelineId, slot, appId));
  }

  private async moveSlotNow(userId: string, pipelineId: string, slot: string, appId: string): Promise<PipelineDetailView> {
    const current = await this.currentVersion(userId, pipelineId);
    if (!current) throw new NotFoundException();
    const definition = current.definition as unknown as CompiledDefinition;
    const own = definition.needs ?? {};
    if (!Object.hasOwn(own, slot)) throw new NotFoundException(`"${slot}" isn't one of its own slots`);
    const found = await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId });
    const app = found?.app;
    const appVersion = found?.version;
    if (!app || !appVersion) throw new NotFoundException();

    const need = own[slot];
    const shared = readAppSource(appVersion.source).needs ?? {};
    if (Object.hasOwn(shared, slot)) {
      if (shared[slot].kind !== need.kind)
        throw new ConflictException(`${app.name} has a slot "${slot}" for something else: rename one of them`);
    } else {
      // "kind" first, as slots are written.
      const { kind, ...rest } = need;
      const source = editAppSource(appVersion.source, (document) =>
        document.setIn(["needs", slot], document.createNode({ kind, ...rest }, { flow: true })),
      );
      await this.apps.save(userId, appId, source);
    }

    // What filled it goes with it, unless the App's is filled already (then the App's is used, as for its other pipelines).
    const mine = await this.prisma.client.binding.findUnique({ where: { pipelineId_slot: { pipelineId, slot } } });
    const theirs = await this.prisma.client.binding.findUnique({ where: { appId_slot: { appId, slot } } });
    if (mine && !theirs)
      await this.prisma.client.binding.update({ where: { bindingId: mine.bindingId }, data: { pipelineId: null, appId } });
    else if (mine) await this.prisma.client.binding.delete({ where: { bindingId: mine.bindingId } });

    const { [slot]: _moved, ...rest } = own;
    // As it holds them, by id: its App and the pipelines it names, whatever they are called now.
    return this.addVersion(userId, pipelineId, definitionToSource({ ...definition, needs: rest }), { app: appId, pipelines: definition.refs?.pipelines ?? {} });
  }

  /** Calendar steps while Google Calendar isn't connected (M14-T1): said on the review screen, before a run waits for it. */
  private async calendarWarnings(userId: string, definition: CompiledDefinition): Promise<CompileIssue[]> {
    const index = definition.steps.findIndex((step) => step.type.startsWith("calendar."));
    if (index < 0) return [];
    // M50-T8: the default account (a step's own slot is checked on its page).
    const google = await googleAccountResources.tryDefault(this.prisma.client, { userId }, { select: { status: true } });
    if (google?.status === "CONNECTED") return [];
    const state = google ? "needs reconnecting" : "isn't connected";
    return [{ path: `steps[${index}]`, message: `Google Calendar ${state}: connect it in Settings, or the run waits for it there` }];
  }

  private async currentVersion(userId: string, pipelineId: string): Promise<PipelineVersion | null> {
    return (await pipelineResources.tryCurrent(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId }))?.version ?? null;
  }

  private draftOf(tx: Tx, userId: string, pipelineId: string): Promise<PipelineVersion | null> {
    return pipelineResources.versions.first(tx, { userId }, { where: { pipelineId, savedAt: null } });
  }

  /** A draft's runs are dry runs (previews); they go with it. */
  private async deleteDraft(tx: Tx, userId: string, draft: PipelineVersion): Promise<void> {
    await tx.run.deleteMany({ where: { pipelineVersionId: draft.pipelineVersionId } });
    await pipelineResources.versions.delete(tx, { userId }, draft.pipelineVersionId);
  }

  /** Two saves (or drafts) at once collide on the version number. */
  private async guardConcurrentSave<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException(SAVED_MEANWHILE);
      }
      throw error;
    }
  }
}

function toJson(value: CompiledDefinition | CompiledPolicy): Prisma.InputJsonValue {
  return value as unknown as Prisma.InputJsonValue;
}

function sameDefinition(version: PipelineVersion, compiled: Compiled): boolean {
  return canonicalJson(version.definition) === canonicalJson(compiled.definition);
}

function summary(
  p: {
    pipelineId: string;
    name: string;
    acronym: string;
    enabled: boolean;
    essential: boolean;
    currentVersionId: string | null;
    autoApproveVersionId: string | null;
    dateCreated: Date;
    dateUpdated: Date;
  },
  currentVersion: number | null,
  hasDraft: boolean,
  app: { appId: string; name: string; acronym: string },
): PipelineSummaryView {
  return {
    pipelineId: p.pipelineId,
    name: p.name,
    acronym: p.acronym,
    enabled: p.enabled,
    essential: p.essential,
    autoApprove: p.autoApproveVersionId !== null && p.autoApproveVersionId === p.currentVersionId,
    currentVersion,
    hasDraft,
    app,
    dateCreated: p.dateCreated.toISOString(),
    dateUpdated: p.dateUpdated.toISOString(),
  };
}

function versionSummary(v: PipelineVersion): PipelineVersionSummaryView {
  return {
    pipelineVersionId: v.pipelineVersionId,
    version: v.version,
    changeSummary: v.changeSummary,
    dateCreated: v.dateCreated.toISOString(),
  };
}

function versionView(v: PipelineVersion): PipelineVersionView {
  return {
    ...versionSummary(v),
    definition: v.definition as unknown as CompiledDefinition,
    policy: v.policy as unknown as CompiledPolicy,
  };
}

/**
 * M72-T10: the question a save asks when its text names another App than the one the pipeline is in (`held`), or
 * none; null when it names that App (M74-T2c1: by its acronym), or when it is in none.
 */
export function appQuestion(
  definition: Pick<CompiledDefinition, "app">,
  held: { appId: string; name: string; acronym: string } | null,
  apps: readonly { appId: string; name: string; acronym: string }[],
): { message: string; question: ReferenceQuestionView } | null {
  if (!held) return null;
  const text = definition.app ?? null;
  if (text === held.acronym) return null;
  const match = text === null ? null : (apps.find((a) => a.acronym === text) ?? null);
  const names = text === null ? "no App" : match ? `"${text}", another App of yours` : `"${text}", which isn't an App of yours`;
  return {
    message: `It is in "${held.name}", and the text names ${names}: choose its App`,
    question: {
      reference: "app",
      text,
      held: { id: held.appId, name: held.name },
      match: match && { id: match.appId, name: match.name },
    },
  };
}

/**
 * M74-T2c1: a saved pipeline's acronym never changes: its text may leave it out (it is kept) or say the same; why
 * another is refused, else null.
 */
function acronymChanged(definition: CompiledDefinition, acronym: string): string | null {
  return definition.acronym !== undefined && definition.acronym !== acronym
    ? `a pipeline's acronym never changes: this one's is "${acronym}" (to name it otherwise, change its title)`
    : null;
}

/** M74-T2c1: the definition with the pipeline's acronym; another one is refused. */
function keepAcronym(definition: CompiledDefinition, acronym: string): void {
  const changed = acronymChanged(definition, acronym);
  if (changed) throw new UnprocessableEntityException({ message: "The pipeline isn't valid", errors: [{ path: "acronym", message: changed }] });
  definition.acronym = acronym;
}

/** The App a source names, as written; undefined when it names none or can't be read. */
function appNamed(source: string): string | undefined {
  try {
    const named = (parseYaml(source) as { app?: unknown } | null)?.app;
    return typeof named === "string" ? named.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * M77-T3a: the text of the new App of its own a new pipeline asks for: titled as it (an App's title is at most 60
 * characters). Refused: one that names its App already, or has no title.
 */
/** M77-T3c2: the App a pipeline is in, of the user's Apps: there is always one (an App with pipelines isn't deleted). */
function itsApp<A extends { appId: string }>(appId: string, apps: readonly A[]): A {
  const app = apps.find((a) => a.appId === appId);
  if (!app) throw new Error(`The pipeline's App ${appId} is gone`);
  return app;
}

/** M77-T3c2: the App a compiled pipeline is in: every one is (`compileHeld` refuses a text that names none). */
function appIdOf(definition: CompiledDefinition): string {
  const appId = definition.refs?.appId;
  if (!appId) throw new BadRequestException({ message: "The pipeline names no App", errors: [NO_APP] });
  return appId;
}

/** M77-T3c1: why a text that names no App is refused. */
export const NO_APP: CompileIssue = { path: "app", message: "say which App it is in (app: <its acronym>), or save it in a new App of its own" };

function newAppText(source: string): string {
  const parsed: unknown = (() => {
    try {
      return parseYaml(source) as unknown;
    } catch {
      return null;
    }
  })();
  const written = (parsed && typeof parsed === "object" ? parsed : {}) as { title?: unknown; app?: unknown };
  if (written.app !== undefined) throw new BadRequestException("It names its App (app:): save it there, or leave app: out for a new App of its own");
  if (typeof written.title !== "string") throw new BadRequestException("It has no title: a new App is titled as its pipeline");
  return `title: ${JSON.stringify(written.title.slice(0, 60).trim())}\n`;
}
