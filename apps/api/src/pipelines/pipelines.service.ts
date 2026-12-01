import { pipelineCost } from "../runs/run-costs";
import { Prisma, type PipelineVersion } from "@realentity/storm-db";
import { JobQueue } from "@realentity/storm-queue";
import {
  emptySlots,
  canonicalJson,
  definitionToSource,
  editAppSource,
  readAppSource,
  type CompiledDefinition,
  type CompiledPolicy,
  type CompilePipelineResponse,
  type CompileIssue,
  type CompileResult,
  type DryRunPipelineResponse,
  withCurrentNames,
  type PipelineDetailView,
  type PipelineSummaryView,
  type PipelineVersionSummaryView,
  type PipelineVersionView,
  type UpdatePipelineRequest,
} from "@realentity/storm-shared";
import { diffDefinitions } from "@realentity/storm-steps";
import { BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { appOf, pipelinesByApp } from "../apps/app-pipelines";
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
  async compile(userId: string, source: string, pipelineId?: string): Promise<CompilePipelineResponse> {
    const result = await this.apps.compileSource(userId, source);
    if (result.ok) result.warnings.push(...(await this.calendarWarnings(userId, result.definition)));
    if (!result.ok || !pipelineId) return { result };
    const current = await this.currentVersion(userId, pipelineId);
    if (!current) return { result };
    // M39-T5: a rename says what follows it.
    const pipeline = await this.prisma.client.pipeline.findFirst({ where: { pipelineId, userId } });
    const renamed =
      pipeline && result.definition.name !== pipeline.name
        ? { from: pipeline.name, to: result.definition.name, followers: await this.apps.referrersOf(userId, pipelineId) }
        : undefined;
    return {
      result,
      diff: diffDefinitions(current.definition as unknown as CompiledDefinition, result.definition),
      ...(renamed ? { renamed } : {}),
    };
  }

  /** `builderChatId`: the builder chat the source came from (docs/design.md §2.1), kept with the version. */
  async create(userId: string, source: string, builderChatId?: string): Promise<PipelineDetailView> {
    const appIds = await this.appsOf(userId, await this.compileOrThrow(userId, source), null);
    const pipelineId = await savingApps(this.prisma, userId, appIds, () => this.createNow(userId, source, appIds, builderChatId));
    return this.get(userId, pipelineId);
  }

  private async createNow(userId: string, source: string, appIds: readonly string[], builderChatId?: string): Promise<string> {
    const compiled = await this.compileOrThrow(userId, source);
    const taken = await this.nameTaken(userId, compiled.definition.name);
    if (taken) throw new ConflictException(taken);
    await this.savePointsOf(userId, compiled, null, appIds);
    const pipeline = await this.prisma.client.$transaction(async (tx) => {
      const created = await tx.pipeline.create({ data: { userId, name: compiled.definition.name } });
      const version = await tx.pipelineVersion.create({
        data: {
          pipelineId: created.pipelineId,
          version: 1,
          definition: toJson(compiled.definition),
          policy: toJson(compiled.policy),
          builderChatId,
          savedAt: new Date(),
        },
      });
      return tx.pipeline.update({ where: { pipelineId: created.pipelineId }, data: { currentVersionId: version.pipelineVersionId } });
    });
    await this.apps.bindPipeline(userId, pipeline.name, pipeline.pipelineId);
    // M50: a slot one of the user's credentials alone fits is filled; the others wait for the user.
    await this.bindings.fillWhereOneFits(userId, { pipelineId: pipeline.pipelineId }, compiled.definition.needs ?? {});
    return pipeline.pipelineId;
  }

  /** M72-T4: why saving this would be refused (as a pipeline's next version, else as a new one). Read only. */
  async problems(userId: string, source: string, pipelineId?: string): Promise<CompileIssue[]> {
    const compiled = await this.apps.compileSource(userId, source);
    if (!compiled.ok) return compiled.errors;
    const pipeline = pipelineId ? await this.prisma.client.pipeline.findFirst({ where: { pipelineId, userId } }) : null;
    const taken = await this.nameTaken(userId, compiled.definition.name, pipelineId);
    const clash = pipeline && (await this.commandTaken(userId, pipeline, compiled.definition));
    return [...(taken ? [{ path: "name", message: taken }] : []), ...(clash ? [{ path: "trigger", message: clash }] : [])];
  }

  /** M49: a pipeline that is on keeps its command only while no other has it: which one does, null when none. */
  async commandTaken(userId: string, pipeline: { pipelineId: string; enabled: boolean }, definition: CompiledDefinition): Promise<string | null> {
    return pipeline.enabled ? this.commands.clash(userId, pipeline.pipelineId, definition) : null;
  }

  /**
   * Saves the next version with a change summary (v1 for a pipeline that only had a draft). Refuses a source that
   * changes nothing.
   */
  async addVersion(userId: string, pipelineId: string, source: string, builderChatId?: string): Promise<PipelineDetailView> {
    const compiled = await this.compileOrThrow(userId, source);
    const before = await this.currentVersion(userId, pipelineId);
    const appIds = await this.appsOf(userId, compiled, before);
    await savingApps(this.prisma, userId, appIds, () => this.addVersionNow(userId, pipelineId, source, before, appIds, builderChatId));
    return this.get(userId, pipelineId);
  }

  private async addVersionNow(
    userId: string,
    pipelineId: string,
    source: string,
    before: PipelineVersion | null,
    appIds: readonly string[],
    builderChatId?: string,
  ): Promise<void> {
    await holdPipeline(this.prisma, userId, pipelineId);
    const compiled = await this.compileOrThrow(userId, source);
    const pipeline = await this.prisma.client.pipeline.findFirst({ where: { pipelineId, userId } });
    if (!pipeline) throw new NotFoundException();
    const taken = await this.nameTaken(userId, compiled.definition.name, pipelineId);
    if (taken) throw new ConflictException(taken);
    const current = await this.currentVersion(userId, pipelineId);
    // Saved by another while this waited: refused, as two saves at once always were.
    if (current?.pipelineVersionId !== before?.pipelineVersionId) throw new ConflictException(SAVED_MEANWHILE);
    const diff = current ? diffDefinitions(current.definition as unknown as CompiledDefinition, compiled.definition) : null;
    if (diff?.changes.length === 0) throw new UnprocessableEntityException("No changes compared to the current version");
    const clash = await this.commandTaken(userId, pipeline, compiled.definition);
    if (clash) throw new ConflictException(clash);
    await this.savePointsOf(userId, compiled, current, appIds);

    await this.guardConcurrentSave(() =>
      this.prisma.client.$transaction(async (tx) => {
        const draft = await this.draftOf(tx, pipelineId);
        const now = new Date();
        let saved: PipelineVersion;
        if (draft && sameDefinition(draft, compiled)) {
          // What was dry-run is what is saved: the draft and its dry runs become this version.
          saved = await tx.pipelineVersion.update({
            where: { pipelineVersionId: draft.pipelineVersionId },
            data: { savedAt: now, changeSummary: diff?.summary ?? null, ...(builderChatId ? { builderChatId } : {}) },
          });
        } else {
          if (draft) await this.deleteDraft(tx, draft);
          saved = await tx.pipelineVersion.create({
            data: {
              pipelineId,
              version: (current?.version ?? 0) + 1,
              definition: toJson(compiled.definition),
              policy: toJson(compiled.policy),
              changeSummary: diff?.summary ?? null,
              builderChatId,
              savedAt: now,
            },
          });
        }
        await tx.pipeline.update({
          where: { pipelineId },
          data: { currentVersionId: saved.pipelineVersionId, name: compiled.definition.name },
        });
      }),
    );
    // What names it, by the name it had (a draft's isn't its own yet) or the one it has now, holds it by id.
    for (const name of new Set([...(pipeline.currentVersionId ? [pipeline.name] : []), compiled.definition.name])) {
      await this.apps.bindPipeline(userId, name, pipelineId);
    }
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

  /** The Apps a save of this is in: the one it goes to, and the one its version now is in. */
  private async appsOf(userId: string, { definition }: Compiled, current: PipelineVersion | null): Promise<string[]> {
    const apps = await this.prisma.client.app.findMany({ where: { userId }, select: { appId: true, name: true } });
    const found = [definition, current?.definition as unknown as CompiledDefinition | undefined].map((d) => appOf(d, apps)?.appId);
    return [...new Set(found.filter((appId) => appId !== undefined))];
  }

  /** Before it is written: their save points, once it turns out that they are the Apps this has to itself. */
  private async savePointsOf(userId: string, compiled: Compiled, current: PipelineVersion | null, held: readonly string[]): Promise<void> {
    const appIds = await this.appsOf(userId, compiled, current);
    if (appIds.some((appId) => !held.includes(appId))) {
      throw new ConflictException("The pipeline's App changed meanwhile. Nothing was saved: try again");
    }
    for (const appId of appIds) await keepSavePoint(this.prisma, appId);
  }

  /**
   * Stores the source as the pipeline's draft (replacing an older draft and its dry runs) and starts a dry run of
   * it. Without a pipeline, creates one that has only this draft until it is saved. M37-T3: with `stopAfter`, the run
   * stops after that step (try up to here).
   */
  async dryRun(userId: string, source: string, pipelineId?: string, stopAfter?: string): Promise<DryRunPipelineResponse> {
    const compiled = await this.compileOrThrow(userId, source);
    if (stopAfter !== undefined && !compiled.definition.steps.some((s) => s.id === stopAfter)) {
      throw new BadRequestException(`The pipeline has no step "${stopAfter}"`);
    }
    await this.controls.assertNotPaused(userId);
    const draft = await this.guardConcurrentSave(() =>
      this.prisma.transaction(async () => {
        const tx = this.prisma.client;
        if (pipelineId) await holdPipeline(this.prisma, userId, pipelineId);
        const pipeline = pipelineId
          ? await tx.pipeline.findFirst({ where: { pipelineId, userId } })
          : await tx.pipeline.create({ data: { userId, name: compiled.definition.name } });
        if (!pipeline) throw new NotFoundException();
        const current = pipeline.currentVersionId
          ? await tx.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.currentVersionId } })
          : null;
        const old = await this.draftOf(tx, pipeline.pipelineId);
        if (old) await this.deleteDraft(tx, old);
        return tx.pipelineVersion.create({
          data: {
            pipelineId: pipeline.pipelineId,
            version: (current?.version ?? 0) + 1,
            definition: toJson(compiled.definition),
            policy: toJson(compiled.policy),
            changeSummary: current
              ? diffDefinitions(current.definition as unknown as CompiledDefinition, compiled.definition).summary
              : null,
          },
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
      const pipeline = await tx.pipeline.findFirst({ where: { pipelineId, userId } });
      if (!pipeline) throw new NotFoundException();
      const draft = await this.draftOf(tx, pipelineId);
      if (draft) await this.deleteDraft(tx, draft);
      if (!pipeline.currentVersionId) await tx.pipeline.delete({ where: { pipelineId } });
    });
  }

  /**
   * Deletes a pipeline: its versions, runs (their steps, proposals and costs), schedule, webhook and the rules and
   * examples only it used. Refused while a run of it is going, or while something starts it by its id (another
   * pipeline's trigger or flow.later, an App's button): those would stop working.
   */
  async remove(userId: string, pipelineId: string): Promise<void> {
    const pipeline = await this.prisma.client.pipeline.findFirst({ where: { pipelineId, userId } });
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
    const app = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    if (!app) throw new NotFoundException();
    const pipelines = (await pipelinesByApp(this.prisma.client, userId)).get(app.name) ?? [];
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
    await this.prisma.client.$transaction([
      this.prisma.client.run.deleteMany({ where: { pipelineVersion: { pipelineId } } }),
      this.prisma.client.rule.deleteMany({ where: { userId, pipelineId } }),
      this.prisma.client.example.deleteMany({ where: { userId, pipelineId } }),
      this.prisma.client.pipeline.deleteMany({ where: { userId, pipelineId } }),
    ]);
    if (wereOn) await this.prisma.afterCommit(() => this.queue.requestScheduleSync());
    if (wereOn) await this.prisma.afterCommit(() => this.commands.sync(userId));
  }

  /** Enabling puts the pipeline on its schedule (the worker syncs pg-boss schedules); disabling takes it off. */
  async update(userId: string, pipelineId: string, body: UpdatePipelineRequest): Promise<PipelineDetailView> {
    if (body.enabled) {
      const pipeline = await this.prisma.client.pipeline.findFirst({ where: { pipelineId, userId } });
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
      const pipeline = await this.prisma.client.pipeline.findFirst({ where: { pipelineId, userId } });
      if (autoApprove && pipeline && !pipeline.currentVersionId)
        throw new ConflictException("Save the pipeline before letting it act without asking");
      autoApproveVersionId = autoApprove ? (pipeline?.currentVersionId ?? null) : null;
    }
    const updated = await this.prisma.client.pipeline.updateMany({
      where: { pipelineId, userId },
      data: { ...flags, ...(autoApproveVersionId !== undefined ? { autoApproveVersionId } : {}) },
    });
    if (updated.count === 0) throw new NotFoundException();
    if (body.enabled !== undefined) await this.queue.requestScheduleSync();
    if (body.enabled !== undefined) await this.commands.sync(userId);
    return this.get(userId, pipelineId);
  }

  async list(userId: string): Promise<PipelineSummaryView[]> {
    const pipelines = await this.prisma.client.pipeline.findMany({
      where: { userId },
      include: { versions: { where: { savedAt: null }, select: { pipelineVersionId: true, definition: true } } },
      orderBy: { name: "asc" },
    });
    const current = await this.prisma.client.pipelineVersion.findMany({
      where: { pipelineVersionId: { in: pipelines.flatMap((p) => (p.currentVersionId ? [p.currentVersionId] : [])) } },
      select: { pipelineVersionId: true, version: true, definition: true },
    });
    const byId = new Map(current.map((v) => [v.pipelineVersionId, v]));
    const apps = await this.prisma.client.app.findMany({ where: { userId }, select: { appId: true, name: true } });
    const latest = await lastRuns(this.prisma, userId);
    return pipelines.map((p) => {
      const version = byId.get(p.currentVersionId ?? "");
      const definition = (version?.definition ?? p.versions[0]?.definition) as unknown as CompiledDefinition | undefined;
      return { ...summary(p, version?.version ?? null, p.versions.length > 0, appOf(definition, apps)), lastRun: latest.get(p.pipelineId) ?? null };
    });
  }

  async get(userId: string, pipelineId: string): Promise<PipelineDetailView> {
    const pipeline = await this.prisma.client.pipeline.findFirst({
      where: { pipelineId, userId },
      include: { versions: { orderBy: { version: "desc" } } },
    });
    if (!pipeline) throw new NotFoundException();
    const current = pipeline.versions.find((v) => v.pipelineVersionId === pipeline.currentVersionId) ?? null;
    const draft = pipeline.versions.find((v) => !v.savedAt) ?? null;
    // M39-T4: the current version and the draft with the names things have now (the editor opens them); history as saved.
    const names = await this.apps.currentNames(userId);
    const now = (v: PipelineVersion) => {
      const view = versionView(v);
      return { ...view, definition: withCurrentNames(view.definition, names, pipeline.currentVersionId ? pipeline.name : undefined) };
    };
    const apps = await this.prisma.client.app.findMany({ where: { userId }, select: { appId: true, name: true } });
    return {
      ...summary(
        pipeline,
        current?.version ?? null,
        draft !== null,
        appOf((current ?? draft)?.definition as CompiledDefinition | undefined, apps),
      ),
      current: current ? now(current) : null,
      draft: draft ? now(draft) : null,
      versions: pipeline.versions.filter((v) => v.savedAt).map(versionSummary),
      cost: await pipelineCost(this.prisma, pipelineId, (current?.definition as CompiledDefinition | undefined) ?? null),
    };
  }

  async getVersion(userId: string, pipelineId: string, version: number): Promise<PipelineVersionView> {
    const row = await this.prisma.client.pipelineVersion.findFirst({
      where: { pipelineId, version, savedAt: { not: null }, pipeline: { userId } },
    });
    if (!row) throw new NotFoundException();
    return versionView(row);
  }

  private async compileOrThrow(userId: string, source: string): Promise<Compiled> {
    const result = await this.apps.compileSource(userId, source);
    if (!result.ok) throw new BadRequestException({ message: "The pipeline doesn't compile", errors: result.errors });
    return result;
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
    const appId =
      definition.refs?.appId ??
      (definition.app
        ? (await this.prisma.client.app.findUnique({ where: { userId_name: { userId, name: definition.app } }, select: { appId: true } }))
            ?.appId
        : undefined);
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
    const app = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    const appVersion = app?.currentVersionId
      ? await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } })
      : null;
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
    return this.addVersion(userId, pipelineId, definitionToSource({ ...definition, needs: rest }));
  }

  /** Calendar steps while Google Calendar isn't connected (M14-T1): said on the review screen, before a run waits for it. */
  private async calendarWarnings(userId: string, definition: CompiledDefinition): Promise<CompileIssue[]> {
    const index = definition.steps.findIndex((step) => step.type.startsWith("calendar."));
    if (index < 0) return [];
    // M50-T8: the default account (a step's own slot is checked on its page).
    const google = await this.prisma.client.googleAccount.findFirst({
      where: { userId },
      orderBy: [{ isDefault: "desc" }, { dateCreated: "asc" }],
      select: { status: true },
    });
    if (google?.status === "CONNECTED") return [];
    const state = google ? "needs reconnecting" : "isn't connected";
    return [{ path: `steps[${index}]`, message: `Google Calendar ${state}: connect it in Settings, or the run waits for it there` }];
  }

  private async currentVersion(userId: string, pipelineId: string): Promise<PipelineVersion | null> {
    const pipeline = await this.prisma.client.pipeline.findFirst({ where: { pipelineId, userId }, select: { currentVersionId: true } });
    if (!pipeline?.currentVersionId) return null;
    return this.prisma.client.pipelineVersion.findUnique({ where: { pipelineVersionId: pipeline.currentVersionId } });
  }

  private draftOf(tx: Tx, pipelineId: string): Promise<PipelineVersion | null> {
    return tx.pipelineVersion.findFirst({ where: { pipelineId, savedAt: null } });
  }

  /** A draft's runs are dry runs (previews); they go with it. */
  private async deleteDraft(tx: Tx, draft: PipelineVersion): Promise<void> {
    await tx.run.deleteMany({ where: { pipelineVersionId: draft.pipelineVersionId } });
    await tx.pipelineVersion.delete({ where: { pipelineVersionId: draft.pipelineVersionId } });
  }

  /** Two saves (or drafts) at once collide on the version number. */
  /**
   * M39-T1: a saved pipeline's name is its own (other pipelines, buttons and the builder name it). A draft that was
   * never saved may share one: it gets it only when saved.
   */
  private async nameTaken(userId: string, name: string, pipelineId?: string): Promise<string | null> {
    const taken = await this.prisma.client.pipeline.findFirst({
      where: { userId, name, currentVersionId: { not: null }, ...(pipelineId ? { pipelineId: { not: pipelineId } } : {}) },
    });
    return taken ? `There is already a pipeline named "${name}": give this one another name` : null;
  }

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
    enabled: boolean;
    essential: boolean;
    currentVersionId: string | null;
    autoApproveVersionId: string | null;
    dateCreated: Date;
    dateUpdated: Date;
  },
  currentVersion: number | null,
  hasDraft: boolean,
  app: { appId: string; name: string } | null,
): PipelineSummaryView {
  return {
    pipelineId: p.pipelineId,
    name: p.name,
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
