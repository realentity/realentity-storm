import { apps as appResources, Prisma, unfinishedRuns } from "@realentity/storm-db";
import {
  appMap,
  withCurrentNames,
  withCurrentRuns,
  type CurrentNames,
  namedPipelines,
  type AppRefs,
  type CompileResult,
  type DefinitionRefs,
  type ReferenceConflictView,
  type AppMapView,
  type AppDataActionView,
  type AppPausedView,
  checkAppSource,
  definitionToSource,
  entityValueAt,
  readAppSource,
  type AddFieldRequest,
  type AppCheckRequest,
  type AppCheckView,
  type AppDefinition,
  type AppDetailView,
  type AppDriftView,
  type AppIssue,
  type AppSaveRefusal,
  type AppSummaryView,
  type AppUsedByView,
  type CompiledDefinition,
  type DataType,
  type DraftTypeRequest,
  type DraftTypeView,
  type EntityListView,
  type EntityQuery,
} from "@realentity/storm-shared";
import { dataIssues, diffApps, draftField, draftType, leafValues, PipelineCompiler, type CompileContext } from "@realentity/storm-steps";
import { BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { parse as parseYaml, parseDocument, stringify } from "yaml";
import { PrismaService } from "../database/prisma.service";
import { BindingsService } from "../bindings/bindings.service";
import { AppUsesService } from "./app-uses.service";
import { AppFilesService } from "./app-files.service";
import { readItems } from "./app-data";
import { savingApp } from "./app-lock";
import { pipelinesByApp } from "./app-pipelines";
import { keepSavePoint } from "./save-points";
import { boundChanges, keptAsHeld, resolvePipelineRefs, type HeldPipelineRefs, type PipelineRow, type ResolvedPipelineRefs } from "./pipeline-refs";
import { AppImportsService } from "./app-imports.service";

type Item = Record<string, unknown>;

interface SavedApp {
  savedWith?: readonly string[];
  /** M72-T10: its buttons' pipelines as chosen in a selector, by the name in the text (null: none). */
  pipelines?: Readonly<Record<string, string | null>>;
  /** M72-T10: a save of several (Save all, an import): what would be asked is kept as held, and said. */
  keep?: boolean;
}

/**
 * Apps (M30): what belongs together, with its data types. Versioned like pipelines; a save that would break one of
 * its pipelines (a type, field or name they use gone) is refused, naming each. Pipelines are compiled against their
 * App's current version through `contextFor`.
 */
@Injectable()
export class AppsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly compiler: PipelineCompiler,
    private readonly imports: AppImportsService,
    private readonly files: AppFilesService,
    private readonly bindings: BindingsService,
    private readonly uses: AppUsesService,
  ) {}

  /** The App a pipeline names (`app:`), for the compiler; nothing for a pipeline outside any App. */
  async contextFor(userId: string, pipeline: unknown): Promise<CompileContext> {
    const name = pipeline && typeof pipeline === "object" ? (pipeline as { app?: unknown }).app : undefined;
    if (typeof name !== "string") return {};
    const app = await this.currentDefinition(userId, name.trim());
    return app ? { app } : {};
  }

  /**
   * M34-T4: what the entities' sources give that their types don't name: a draft field each (in at least two
   * entities), the most common first.
   */
  async drift(userId: string, appId: string): Promise<AppDriftView[]> {
    const app = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    const version = app?.currentVersionId
      ? await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } })
      : null;
    if (!app || !version) throw new NotFoundException();
    const definition = readAppSource(version.source);
    const drift: AppDriftView[] = [];
    for (const [typeName, type] of Object.entries(definition.types)) {
      if (type.mine) continue;
      const rows = await this.prisma.client.dataEntity.findMany({
        where: { appId, type: typeName, removedAt: null },
        select: { value: true },
        orderBy: { lastSeenAt: "desc" },
        take: 1000,
      });
      const fields = new Map<string, unknown[]>();
      for (const row of rows) {
        for (const [name, values] of leafValues(row.value as Item)) {
          if (name in type.fields || Object.keys(type.fields).some((f) => name.startsWith(`${f}.`))) continue;
          fields.set(name, [...(fields.get(name) ?? []), ...values]);
        }
      }
      for (const [field, values] of fields) {
        const suggested = draftField(values);
        if (!suggested || values.length < 2) continue;
        const examples = [...new Set(values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))))]
          .slice(0, 3)
          .map((v) => v.slice(0, 80));
        drift.push({ type: typeName, field, count: values.length, suggested, examples });
      }
    }
    return drift.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type) || a.field.localeCompare(b.field));
  }

  /** M34-T4: one of them added to its type, as the next version (the comments in the YAML kept). */
  addField(userId: string, appId: string, request: AddFieldRequest): Promise<AppDetailView> {
    return savingApp(this.prisma, userId, appId, () => this.addFieldNow(userId, appId, request));
  }

  private async addFieldNow(userId: string, appId: string, { type, field }: AddFieldRequest): Promise<AppDetailView> {
    const found = (await this.drift(userId, appId)).find((d) => d.type === type && d.field === field);
    if (!found) throw new NotFoundException(`${type} has no "${field}" to add`);
    const app = await this.prisma.client.app.findFirstOrThrow({ where: { appId, userId } });
    const version = await this.prisma.client.appVersion.findUniqueOrThrow({ where: { appVersionId: app.currentVersionId! } });
    const document = parseDocument(version.source);
    const { required: _, mine: __, ...authored } = found.suggested;
    document.setIn(["types", type, "fields", field], document.createNode(authored, { flow: true }));
    return this.save(userId, appId, document.toString({ lineWidth: 0 }));
  }

  /** M34: the user's Apps as they are, for the builder. */
  async definitions(userId: string): Promise<AppDefinition[]> {
    const apps = await this.prisma.client.app.findMany({ where: { userId, currentVersionId: { not: null } }, orderBy: { name: "asc" } });
    const versions = await this.prisma.client.appVersion.findMany({
      where: { appVersionId: { in: apps.map((a) => a.currentVersionId!) } },
    });
    return versions.map((v) => readAppSource(v.source));
  }

  /**
   * M34: an App's id, name, current YAML and its pipelines' current definitions, for a chat about it; M72-T10: with their
   * ids by their names.
   */
  async forBuilder(userId: string, appId: string): Promise<{ name: string; source: string; pipelines: CompiledDefinition[]; pipelineIds: Record<string, string> }> {
    const app = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    const version = app?.currentVersionId
      ? await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } })
      : null;
    if (!app || !version) throw new NotFoundException();
    const pipelines = await this.prisma.client.pipeline.findMany({ where: { userId, currentVersionId: { not: null } } });
    const versions = await this.prisma.client.pipelineVersion.findMany({
      where: { pipelineVersionId: { in: pipelines.map((p) => p.currentVersionId!) } },
    });
    const names = await this.currentNames(userId);
    const own = versions
      .map((v) => ({ v, definition: v.definition as unknown as CompiledDefinition }))
      .filter(({ definition }) => belongsTo(definition, app.appId, app.name))
      .map(({ v, definition }) => ({ pipelineId: v.pipelineId, definition: withCurrentNames(definition, names, pipelines.find((p) => p.pipelineId === v.pipelineId)?.name) }));
    return {
      name: app.name,
      source: withCurrentRuns(version.source, version.refs as AppRefs | null, names),
      pipelines: own.map((p) => p.definition),
      pipelineIds: Object.fromEntries(own.map((p) => [p.definition.name, p.pipelineId])),
    };
  }

  /**
   * Deletes an App: its versions and the entities it keeps. Refused while pipelines belong to it (they would compile
   * against nothing): delete them, or move them to another App, first. With the App to itself: nothing is saved into
   * it meanwhile, and its files leave the disk only once it is deleted (M72-T7).
   */
  remove(userId: string, appId: string): Promise<void> {
    return savingApp(this.prisma, userId, appId, () => this.removeNow(userId, appId));
  }

  private async removeNow(userId: string, appId: string): Promise<void> {
    const app = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    if (!app) throw new NotFoundException();
    const pipelines = (await this.list(userId)).find((a) => a.appId === appId)?.pipelines ?? [];
    if (pipelines.length > 0) {
      const names = pipelines.map((p) => `"${p.name}"`).join(", ");
      throw new ConflictException(`${names} ${pipelines.length === 1 ? "belongs" : "belong"} to "${app.name}": delete or move ${pipelines.length === 1 ? "it" : "them"} first`);
    }
    await this.files.removeApp(appId);
    // M72-T2: its open draft is discarded with it (kept, never deleted), not left as a new App's.
    await this.prisma.client.$transaction([
      this.prisma.client.appDraft.updateMany({ where: { appId, status: "open" }, data: { status: "discarded" } }),
      this.prisma.client.app.delete({ where: { appId } }),
    ]);
  }

  /** M34: the App of that name, with its id and current version's definition; null when there is none. */
  async byName(userId: string, name: string): Promise<{ appId: string; definition: AppDefinition } | null> {
    const app = await this.prisma.client.app.findUnique({ where: { userId_name: { userId, name } } });
    if (!app?.currentVersionId) return null;
    const version = await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } });
    return version ? { appId: app.appId, definition: readAppSource(version.source) } : null;
  }

  /** M72-T10: the user's App of that id, with its current version's definition; null when there is none. */
  async byId(userId: string, appId: string): Promise<{ appId: string; definition: AppDefinition } | null> {
    const app = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    if (!app?.currentVersionId) return null;
    const version = await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } });
    return version ? { appId: app.appId, definition: readAppSource(version.source) } : null;
  }

  /** M34: a pipeline's source compiled against an App not saved yet. */
  compileWith(source: string, app: AppDefinition) {
    return Promise.resolve(this.compiler.compileText(source, { app }));
  }

  /**
   * Pipeline source as YAML, compiled against its App. `app` (M72-T10): its App, chosen by id, whatever the text
   * names (null: none); left out, the App the text names. The pipelines it names, bound by id as the version before
   * (`held`) holds them and as the user chose them (`chosen`): what is asked first is in `asked`.
   */
  async compileSource(
    userId: string,
    source: string,
    app?: { appId: string; name: string } | null,
    held: HeldPipelineRefs | null = null,
    chosen: Readonly<Record<string, string | null>> = {},
  ): Promise<CompileResult & { asked?: ResolvedPipelineRefs["questions"] }> {
    let parsed: unknown;
    try {
      parsed = parseYaml(source);
    } catch {
      return this.compiler.compileText(source);
    }
    if (app !== undefined && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const { app: _named, ...rest } = parsed as Record<string, unknown>;
      parsed = app ? { ...parsed, app: app.name } : rest;
    }
    const result = this.compiler.compile(parsed, await this.contextFor(userId, parsed));
    if (result.ok) {
      // M39-T2: what it names, by id; a pipeline it names that is bound to none is a warning (M72-T10: it starts none).
      const { refs, unbound, questions } = await this.refsOf(userId, result.definition, held, chosen);
      if (app) refs.appId = app.appId;
      result.definition.refs = refs;
      for (const name of unbound) {
        result.warnings.push({ path: "", message: `There is no pipeline "${name}" chosen: it starts none until one is` });
      }
      return Object.assign(result, { asked: questions });
    }
    return result;
  }

  /**
   * M39-T5: what refers to a pipeline, by id: other pipelines (their run.finished trigger, a flow.later step) and Apps'
   * buttons, as their current versions say. Those going with it (an App uninstalled with its pipelines) don't count.
   */
  async referrersOf(userId: string, pipelineId: string, going: { appId?: string; pipelineIds?: string[] } = {}): Promise<string[]> {
    const pipelines = await this.prisma.client.pipeline.findMany({
      where: { userId, currentVersionId: { not: null }, pipelineId: { notIn: [pipelineId, ...(going.pipelineIds ?? [])] } },
    });
    const versions = await this.prisma.client.pipelineVersion.findMany({ where: { pipelineVersionId: { in: pipelines.map((p) => p.currentVersionId!) } } });
    const followers: string[] = [];
    for (const pipeline of pipelines) {
      const definition = versions.find((v) => v.pipelineVersionId === pipeline.currentVersionId)?.definition as unknown as CompiledDefinition | undefined;
      const names = Object.entries(definition?.refs?.pipelines ?? {}).filter(([, id]) => id === pipelineId).map(([name]) => name);
      if (names.length === 0 || !definition) continue;
      const how = namedPipelines({ trigger: definition.trigger, steps: [] }).some((n) => names.includes(n)) ? "its trigger" : "a flow.later step";
      followers.push(`"${pipeline.name}" (${how})`);
    }
    const apps = await this.prisma.client.app.findMany({
      where: { userId, currentVersionId: { not: null }, ...(going.appId ? { appId: { not: going.appId } } : {}) },
    });
    const appVersions = await this.prisma.client.appVersion.findMany({ where: { appVersionId: { in: apps.map((a) => a.currentVersionId!) } } });
    for (const app of apps) {
      const refs = appVersions.find((v) => v.appVersionId === app.currentVersionId)?.refs as AppRefs | null | undefined;
      if (Object.values(refs?.pipelines ?? {}).includes(pipelineId)) followers.push(`a button of "${app.name}"`);
    }
    return followers;
  }

  /** M39-T4: the names the user's Apps and saved pipelines have now, by id: what a definition is shown with. */
  async currentNames(userId: string): Promise<CurrentNames> {
    const [apps, pipelines] = await Promise.all([
      this.prisma.client.app.findMany({ where: { userId }, select: { appId: true, name: true } }),
      this.prisma.client.pipeline.findMany({ where: { userId, currentVersionId: { not: null } }, select: { pipelineId: true, name: true } }),
    ]);
    return {
      apps: Object.fromEntries(apps.map((a) => [a.appId, a.name])),
      pipelines: Object.fromEntries(pipelines.map((p) => [p.pipelineId, p.name])),
    };
  }

  /**
   * M39-T2: the App and the saved pipelines a definition names, by id. M72-T10: the pipelines as `resolvePipelineRefs`
   * binds them (the App is the caller's, by id, M72-T10 step 1).
   */
  private async refsOf(
    userId: string,
    definition: CompiledDefinition,
    held: HeldPipelineRefs | null,
    chosen: Readonly<Record<string, string | null>>,
  ): Promise<{ refs: DefinitionRefs } & Omit<ResolvedPipelineRefs, "pipelines">> {
    const app = definition.app ? await this.prisma.client.app.findUnique({ where: { userId_name: { userId, name: definition.app } } }) : null;
    const { pipelines, ...rest } = resolvePipelineRefs(namedPipelines(definition), held, await this.savedPipelines(userId), chosen);
    return { refs: { ...(app ? { appId: app.appId } : {}), pipelines }, ...rest };
  }

  /**
   * M39-T2: the pipelines an App's buttons run (its pages' actions), by id. M72-T10: as `resolvePipelineRefs` binds
   * them against the version before (`held`) and the user's choice.
   */
  async appRefsOf(
    userId: string,
    definition: AppDefinition,
    held: HeldPipelineRefs | null = null,
    chosen: Readonly<Record<string, string | null>> = {},
  ): Promise<{ refs: AppRefs } & Omit<ResolvedPipelineRefs, "pipelines">> {
    const { pipelines, ...rest } = resolvePipelineRefs(buttonRuns(definition), held, await this.savedPipelines(userId), chosen);
    return { refs: { pipelines }, ...rest };
  }

  /** The user's saved pipelines, what a reference may be bound to. */
  private savedPipelines(userId: string): Promise<PipelineRow[]> {
    return this.prisma.client.pipeline.findMany({ where: { userId, currentVersionId: { not: null } }, select: { pipelineId: true, name: true } });
  }

  /**
   * M72-T10: what a save of several (Save all, an import) wrote, bound among itself: the App's buttons and the
   * pipelines' triggers and flow.laters that name one of `saved` and are bound to none hold it by id, as the App is
   * saved ahead of its pipelines and a trigger can name one further down. Only the versions this save made: nothing
   * else binds itself to them (references by id).
   */
  async bindWithin(appId: string | null, saved: Readonly<Record<string, string>>): Promise<void> {
    const client = this.prisma.client;
    const app = appId ? await client.app.findUnique({ where: { appId }, select: { currentVersionId: true } }) : null;
    const appVersion = app?.currentVersionId ? await client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } }) : null;
    if (appVersion) {
      const refs = (appVersion.refs as AppRefs | null)?.pipelines ?? {};
      const bound = Object.fromEntries(
        buttonRuns(appVersion.definition as unknown as AppDefinition).flatMap((name) => (saved[name] && !Object.hasOwn(refs, name) ? [[name, saved[name]]] : [])),
      );
      if (Object.keys(bound).length > 0) {
        await client.appVersion.update({ where: { appVersionId: appVersion.appVersionId }, data: { refs: toJson({ pipelines: { ...refs, ...bound } }) } });
      }
    }
    const pipelines = await client.pipeline.findMany({ where: { pipelineId: { in: Object.values(saved) } }, select: { currentVersionId: true } });
    const versions = await client.pipelineVersion.findMany({ where: { pipelineVersionId: { in: pipelines.flatMap((p) => (p.currentVersionId ? [p.currentVersionId] : [])) } } });
    for (const version of versions) {
      const definition = version.definition as unknown as CompiledDefinition;
      const refs = definition.refs?.pipelines ?? {};
      const bound = Object.fromEntries(namedPipelines(definition).flatMap((name) => (saved[name] && !Object.hasOwn(refs, name) ? [[name, saved[name]]] : [])));
      if (Object.keys(bound).length > 0) {
        await client.pipelineVersion.update({
          where: { pipelineVersionId: version.pipelineVersionId },
          data: { definition: toJson({ ...definition, refs: { ...definition.refs, pipelines: { ...refs, ...bound } } }) },
        });
      }
    }
  }

  async list(userId: string): Promise<AppSummaryView[]> {
    const apps = await this.prisma.client.app.findMany({ where: { userId }, orderBy: { name: "asc" } });
    const pipelines = await pipelinesByApp(this.prisma.client, userId);
    const versions = await this.prisma.client.appVersion.findMany({
      where: { appVersionId: { in: apps.flatMap((a) => (a.currentVersionId ? [a.currentVersionId] : [])) } },
    });
    const counts = await this.prisma.client.dataEntity.groupBy({
      by: ["appId", "type"],
      where: { appId: { in: apps.map((a) => a.appId) }, removedAt: null },
      _count: { _all: true },
    });
    return apps.map((app) => {
      const version = versions.find((v) => v.appVersionId === app.currentVersionId);
      const definition = version ? readAppSource(version.source) : undefined;
      return {
        appId: app.appId,
        name: app.name,
        icon: definition?.icon ?? "list",
        version: version?.version ?? null,
        types: Object.keys(definition?.types ?? {}).map((name) => ({
          name,
          entities: counts.find((c) => c.appId === app.appId && c.type === name)?._count._all ?? 0,
        })),
        pipelines: pipelines.get(app.name) ?? [],
        example: (app.example as { id?: string } | null)?.id ?? null,
      };
    });
  }

  async get(userId: string, appId: string): Promise<AppDetailView> {
    const app = await this.prisma.client.app.findFirst({
      where: { appId, userId },
      include: { versions: { orderBy: { version: "desc" } } },
    });
    if (!app) throw new NotFoundException();
    const current = app.versions.find((v) => v.appVersionId === app.currentVersionId);
    if (!current) throw new NotFoundException();
    // M39-T4: its buttons' pipelines under their names now.
    const source = withCurrentRuns(current.source, current.refs as AppRefs | null, await this.currentNames(userId));
    const definition = readAppSource(source);
    const summary = (await this.list(userId)).find((a) => a.appId === appId)!;
    return {
      ...summary,
      paused: app.pausedAt ? await this.pausedView(userId, { appId, name: app.name }, app.pausedAt) : null,
      dataActions: (await this.prisma.client.appDataAction.findMany({ where: { appId }, orderBy: { dateCreated: "desc" }, take: 50 })).map((a) => ({
        kind: a.kind as AppDataActionView["kind"],
        target: a.target,
        counts: a.counts as unknown as AppDataActionView["counts"],
        dateCreated: a.dateCreated.toISOString(),
      })),
      definition,
      usedBy: await this.uses.usedBy(userId, appId),
      imports: await this.imports.available(userId, definition),
      source,
      versions: app.versions.map((v) => ({ version: v.version, changeSummary: v.changeSummary, dateCreated: v.dateCreated.toISOString() })),
    };
  }

  /**
   * M72-T7e: pauses the App, or resumes it. Paused, no new run of its pipelines starts and its data changes only by the
   * runs that had started; the App and its pipelines can still be saved. With the App to itself, so a change of its data
   * under way ends first. Resuming turns no pipeline on: each stays as it was.
   */
  async pause(userId: string, appId: string, paused: boolean): Promise<AppDetailView> {
    await savingApp(this.prisma, userId, appId, async () => {
      const app = await this.prisma.client.app.findFirstOrThrow({ where: { appId, userId } });
      if (paused !== (app.pausedAt !== null)) await this.prisma.client.app.update({ where: { appId }, data: { pausedAt: paused ? new Date() : null } });
    });
    return this.get(userId, appId);
  }

  private async pausedView(userId: string, app: { appId: string; name: string }, since: Date): Promise<AppPausedView> {
    const runs = await unfinishedRuns(this.prisma.client, userId, app);
    return {
      since: since.toISOString(),
      runs: runs.map((r) => ({
        runId: r.runId,
        pipelineId: r.pipelineVersion.pipeline.pipelineId,
        pipeline: r.pipelineVersion.pipeline.name,
        status: r.status,
        dryRun: r.dryRun,
        startedAt: r.startedAt.toISOString(),
      })),
    };
  }

  /** M37-T4: the App's map: what starts its pipelines, what they write and read, its pages and their buttons. */
  async map(userId: string, appId: string): Promise<AppMapView> {
    const detail = await this.get(userId, appId);
    const ids = detail.pipelines.map((p) => p.pipelineId);
    const pipelines = await this.prisma.client.pipeline.findMany({ where: { pipelineId: { in: ids } } });
    const versions = await this.prisma.client.pipelineVersion.findMany({
      where: { pipelineVersionId: { in: pipelines.flatMap((p) => (p.currentVersionId ? [p.currentVersionId] : [])) } },
      select: { pipelineVersionId: true, definition: true },
    });
    const entities = Object.fromEntries(detail.types.map((t) => [t.name, t.entities]));
    return appMap(
      detail.definition,
      detail.pipelines.flatMap((p) => {
        const current = pipelines.find((x) => x.pipelineId === p.pipelineId)?.currentVersionId;
        const version = versions.find((v) => v.pipelineVersionId === current);
        return version ? [{ ...p, definition: version.definition as unknown as CompiledDefinition }] : [];
      }),
      entities,
      // M66-T4: its uses, each by the App and type chosen for it.
      Object.fromEntries((await this.uses.of(userId, appId)).map((u) => [u.name, u.source ? `${u.source.app} › ${u.source.type}` : null])),
    );
  }

  /** `pipelines` (M72-T10): its buttons' pipelines as chosen, by id. */
  async create(userId: string, source: string, pipelines: Readonly<Record<string, string | null>> = {}): Promise<AppDetailView> {
    const appId = await this.prisma.transaction(() => this.createNow(userId, source, pipelines));
    return this.get(userId, appId);
  }

  private async createNow(userId: string, source: string, pipelines: Readonly<Record<string, string | null>>): Promise<string> {
    const definition = parseApp(source);
    const refs = toJson((await this.appRefsOf(userId, definition, null, pipelines)).refs);
    const appId = await this.unique(() =>
      this.prisma.client.$transaction(async (tx) => {
        // M74: its acronym made from its name, free among the user's Apps; never changed after.
        const acronym = await appResources.freeAcronym(tx, { userId }, definition.name);
        const app = await tx.app.create({ data: { userId, name: definition.name, acronym } });
        const version = await tx.appVersion.create({ data: { appId: app.appId, version: 1, definition: toJson(definition), source, refs } });
        await tx.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
        return app.appId;
      }),
    );
    await keepSavePoint(this.prisma, appId, true);
    // M50: a slot one of the user's credentials alone fits is filled; the others wait for the user.
    await this.bindings.fillWhereOneFits(userId, { appId }, definition.needs ?? {});
    // M66: its uses filled by the App and type they name, and other Apps' uses by this one.
    await this.uses.fillWhereNamed(userId, appId, null);
    return appId;
  }

  /**
   * The next version. Every pipeline of the App (by its old name) is compiled against it first: one that no longer
   * compiles refuses the save, named with its errors. `savedWith`: the pipelines the caller saves with it, in one
   * transaction, whose next versions it compiled against this one: what is saved of them now doesn't count (a field
   * renamed with the pipeline that uses it, M72-T4). It never changes the App's data: one that the data doesn't allow
   * is refused, whoever saves it (M72-T7e). All of it in one transaction with the App to itself: none of its data
   * changes between that check and the new version.
   */
  save(userId: string, appId: string, source: string, saved: SavedApp = {}): Promise<AppDetailView> {
    return savingApp(this.prisma, userId, appId, () => this.saveNow(userId, appId, source, saved));
  }

  private async saveNow(userId: string, appId: string, source: string, { savedWith = [], pipelines = {}, keep = false }: SavedApp): Promise<AppDetailView> {
    const definition = parseApp(source);
    const app = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    const current = app?.currentVersionId
      ? await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } })
      : null;
    if (!app || !current) throw new NotFoundException();
    const previous = readAppSource(current.source);
    // M72-T10: its buttons' pipelines held by id: one named otherwise, or bound since, is asked first (a save of several
    // keeps it as held instead, and says so); one chosen otherwise is a change of its own, though the text is the same.
    const heldRefs = (current.refs as AppRefs | null)?.pipelines ?? null;
    const resolved = await this.appRefsOf(userId, definition, { named: buttonRuns(previous), refs: heldRefs }, pipelines);
    const { pipelines: bound, questions, kept } = keep
      ? keptAsHeld({ ...resolved, pipelines: resolved.refs.pipelines })
      : { pipelines: resolved.refs.pipelines, questions: resolved.questions, kept: [] };
    const appRefs = { pipelines: bound };
    if (questions.length > 0) {
      throw new ConflictException({
        message: `${questions.map((q) => q.message).join("; ")}. Nothing was saved`,
        questions: questions.map((q) => q.question),
      } satisfies ReferenceConflictView);
    }
    const names = (await this.currentNames(userId)).pipelines;
    const changes = [...diffApps(previous, definition), ...boundChanges(heldRefs, appRefs.pipelines, names)];
    if (changes.length === 0) throw new UnprocessableEntityException("No changes compared to the current version");
    changes.push(...kept);

    const refusal = await this.refusalOf(userId, { appId, name: app.name, definition: previous }, definition, savedWith);
    if (refusal) throw new ConflictException(refusal);
    await keepSavePoint(this.prisma, appId);
    const refs = toJson(appRefs);
    await this.unique(() =>
      this.prisma.client.$transaction(async (tx) => {
        const version = await tx.appVersion.create({
          data: { appId, version: current.version + 1, definition: toJson(definition), source, changeSummary: changes.join("\n"), refs },
        });
        await tx.app.update({ where: { appId }, data: { currentVersionId: version.appVersionId, name: definition.name } });
      }),
    );
    await this.bindings.carryOver({ appId }, readAppSource(current.source).needs ?? {}, definition.needs ?? {});
    await this.bindings.fillWhereOneFits(userId, { appId }, definition.needs ?? {});
    await this.uses.fillWhereNamed(userId, appId, previous);
    return this.get(userId, appId);
  }

  /**
   * M72-T4: why a next version of the App (`saved`, as it is now) is refused, null when it isn't: its pipelines that
   * would break, but those saved with it; then its data, when that doesn't allow it (M72-T7e). Read only: the
   * builder's check asks it too.
   */
  async refusalOf(
    userId: string,
    saved: { appId: string; name: string; definition: AppDefinition },
    definition: AppDefinition,
    savedWith: readonly string[] = [],
  ): Promise<AppSaveRefusal | null> {
    const broken = (await this.brokenPipelines(userId, saved.appId, saved.name, definition)).filter((p) => !savedWith.includes(p.name));
    if (broken.length > 0) {
      return {
        message: `It would break ${broken.length === 1 ? `"${broken[0].name}"` : `${broken.length} pipelines`}: change ${broken.length === 1 ? "it" : "them"} first, or keep what they use`,
        errors: broken.flatMap((p) => p.errors.map((e) => ({ path: `${p.name}: ${e.path || "(pipeline)"}`, message: e.message }))),
        pipelines: broken,
      };
    }
    const errors = await this.dataIssuesOf(saved.appId, saved.definition, definition);
    return errors.length > 0 ? { message: `The data saved in "${saved.name}" doesn't allow this change`, errors } : null;
  }

  /** M66-T4: other Apps' uses a version of this App would no longer fit: said, and a save asks first. */
  usesBrokenBy(userId: string, appId: string, definition: AppDefinition): Promise<AppUsedByView[]> {
    return this.uses.brokenBy(userId, appId, definition);
  }

  /** M72-T7e: why the saved data of this App doesn't allow a version of it, entities no longer in their source too. Read only. */
  dataIssuesOf(appId: string, before: AppDefinition, after: AppDefinition): Promise<AppIssue[]> {
    return dataIssues(before, after, readItems(this.prisma.client, appId));
  }

  /**
   * M35-T1: a draft checked while it is edited, nothing saved: its problems with their lines; of an App's draft, also its
   * pipelines compiled against it (what Save would refuse) and what it changes.
   */
  async check(userId: string, { source, appId, bindings }: AppCheckRequest): Promise<AppCheckView> {
    const app = appId ? await this.prisma.client.app.findFirst({ where: { appId, userId } }) : null;
    if (appId && !app) throw new NotFoundException();
    const { definition, errors } = checkAppSource(source);
    if (!definition) return { ok: false, errors, pipelines: [], changes: [], usedBy: [], data: [], buttons: {}, asked: [] };
    const current = app?.currentVersionId
      ? await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } })
      : null;
    const pipelines = await this.brokenPipelines(userId, app?.appId ?? null, app?.name ?? definition.name, definition);
    const before = current && readAppSource(current.source);
    // M72-T10: its buttons' pipelines, as a save would bind them (with what was picked), and what it would ask.
    const heldRefs = (current?.refs as AppRefs | null | undefined)?.pipelines ?? null;
    const resolved = await this.appRefsOf(userId, definition, before ? { named: buttonRuns(before), refs: heldRefs } : null, bindings?.pipelines);
    const names = (await this.currentNames(userId)).pipelines;
    const changes = before ? [...diffApps(before, definition), ...boundChanges(heldRefs, resolved.refs.pipelines, names)] : [];
    // M39-T5: a rename says what follows it.
    const renamed =
      app && definition.name !== app.name
        ? { from: app.name, to: definition.name, followers: (await this.forBuilder(userId, app.appId)).pipelines.map((p) => p.name).sort((a, b) => a.localeCompare(b)) }
        : undefined;
    // M66-T4: other Apps' uses it would no longer fit: said, and Save asks first.
    const usedBy = app ? await this.usesBrokenBy(userId, app.appId, definition) : [];
    // M72-T7e: what its data doesn't allow: Save refuses it.
    const data = app && before ? await this.dataIssuesOf(app.appId, before, definition) : [];
    return {
      ok: pipelines.length === 0 && data.length === 0,
      errors: [],
      pipelines,
      changes,
      ...(renamed ? { renamed } : {}),
      usedBy,
      data,
      buttons: resolved.refs.pipelines,
      asked: resolved.questions.map((q) => q.message),
    };
  }

  async entities(userId: string, appId: string, typeName: string, query: EntityQuery): Promise<EntityListView> {
    const app = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    const version = app?.currentVersionId
      ? await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } })
      : null;
    const definition = version ? readAppSource(version.source) : undefined;
    const dataType: DataType | undefined = definition && Object.hasOwn(definition.types, typeName) ? definition.types[typeName] : undefined;
    if (!app || !definition || !dataType) throw new NotFoundException();
    const where = { appId, type: typeName, removedAt: query.removed ? { not: null } : null };
    const [rows, total] = await Promise.all([
      this.prisma.client.dataEntity.findMany({ where, orderBy: { firstSeenAt: "desc" }, skip: query.offset, take: query.limit }),
      this.prisma.client.dataEntity.count({ where }),
    ]);
    return {
      app: definition.name,
      type: typeName,
      dataType,
      total,
      entities: rows.map((row) => ({
        key: row.key,
        value: row.value as Item,
        mine: row.mine as Item,
        firstSeenAt: row.firstSeenAt.toISOString(),
        lastSeenAt: row.lastSeenAt.toISOString(),
        removedAt: row.removedAt?.toISOString() ?? null,
      })),
    };
  }

  /**
   * M30-T7: a type drafted from what a step of a run gave (a dry run of the source): its list of objects (`field`, or
   * the first one), across every item of a forEach step; without one, the list it was given.
   */
  async draftType(userId: string, { runId, stepKey, field }: DraftTypeRequest): Promise<DraftTypeView> {
    const run = await this.prisma.client.run.findFirst({ where: { runId, userId }, select: { runId: true } });
    if (!run) throw new NotFoundException();
    const steps = await this.prisma.client.step.findMany({ where: { runId, stepKey, status: "DONE" }, orderBy: { itemIndex: "asc" } });
    if (steps.length === 0) throw new NotFoundException(`"${stepKey}" has no output in this run`);
    const objects = (values: unknown[]) => values.filter((o): o is Item => !!o && typeof o === "object" && !Array.isArray(o));
    const listOf = (records: Item[]) => {
      const name = field ?? Object.keys(records[0] ?? {}).find((n) => records.some((o) => isObjectList(o[n])));
      return name ? records.flatMap((o) => (isObjectList(o[name]) ? o[name] : [])) : [];
    };
    // What the step gave; else what it was given (data.save's items, when they were all saved before).
    const outputs = objects(steps.map((s) => s.output as unknown));
    const fromOutput = listOf(outputs);
    const items = fromOutput.length > 0 ? fromOutput : listOf(objects(steps.map((s) => s.input as unknown)));
    return drafted(items.length > 0 ? items : outputs);
  }

  /** M35-T4: a type drafted from a pasted sample: its list of items (the first one in it), or the one item it is. */
  draftTypeFromSample(sample: unknown): DraftTypeView {
    const items = Array.isArray(sample)
      ? sample.filter((o): o is Item => !!o && typeof o === "object" && !Array.isArray(o))
      : sample && typeof sample === "object"
        ? (Object.values(sample).find(isObjectList) ?? [sample as Item])
        : [];
    return drafted(items);
  }

  /** M35-T5: the pipelines naming the App (by its name now) that wouldn't compile against this definition, but these. */
  async brokenBy(userId: string, name: string, definition: AppDefinition, except: string[] = []) {
    const app = await this.prisma.client.app.findUnique({ where: { userId_name: { userId, name } } });
    return (await this.brokenPipelines(userId, app?.appId ?? null, name, definition)).filter((p) => !except.includes(p.name));
  }

  /**
   * The App's pipelines (M39-T3: by the id their version was saved with, else by name) compiled against a version of
   * it; under its new name when it is renamed, as the pipelines will then show it (M39-T4).
   */
  private async brokenPipelines(userId: string, appId: string | null, name: string, definition: AppDefinition) {
    const broken: { pipelineId: string; name: string; errors: AppIssue[] }[] = [];
    for (const pipeline of await this.ownPipelines(userId, appId, name)) {
      const result = this.compiler.compileText(definitionToSource({ ...pipeline.compiled, app: definition.name }), { app: definition });
      if (!result.ok) broken.push({ pipelineId: pipeline.pipelineId, name: pipeline.name, errors: result.errors });
    }
    return broken;
  }

  /** The saved pipelines of an App, as their current versions name it. */
  private async ownPipelines(userId: string, appId: string | null, name: string) {
    const pipelines = await this.prisma.client.pipeline.findMany({ where: { userId, currentVersionId: { not: null } } });
    const versions = await this.prisma.client.pipelineVersion.findMany({
      where: { pipelineVersionId: { in: pipelines.map((p) => p.currentVersionId!) } },
    });
    return versions.flatMap((version) => {
      const compiled = version.definition as unknown as CompiledDefinition;
      if (!belongsTo(compiled, appId, name)) return [];
      const pipeline = pipelines.find((p) => p.pipelineId === version.pipelineId)!;
      return [{ pipelineId: pipeline.pipelineId, name: pipeline.name, compiled }];
    });
  }

  /**
   * M72-T7e: what would no longer work without part of the App (`without`: as the save that removes it leaves the App):
   * its pipelines that wouldn't compile, and other Apps' uses that wouldn't fit. `mentions`: its other pipelines whose
   * text names `named`, a use the compiler doesn't follow (a data.map expression, an LLM's fields).
   */
  async usesOf(userId: string, app: { appId: string; name: string }, without: AppDefinition, named?: string): Promise<{ issues: AppIssue[]; mentions: string[] }> {
    const broken = await this.brokenPipelines(userId, app.appId, app.name, without);
    const usedBy = await this.usesBrokenBy(userId, app.appId, without);
    const word = named ? new RegExp(`(^|[^A-Za-z0-9_$])${named.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_])`) : null;
    const mentions = word
      ? (await this.ownPipelines(userId, app.appId, app.name))
          .filter((p) => !broken.some((b) => b.pipelineId === p.pipelineId) && word.test(definitionToSource(p.compiled)))
          .map((p) => p.name)
      : [];
    return {
      issues: [
        ...broken.flatMap((p) => p.errors.map((e) => ({ path: `${p.name}: ${e.path || "(pipeline)"}`, message: e.message }))),
        ...usedBy.map((u) => ({ path: u.app, message: `reads its ${u.type} (${u.fields.join(", ")})${u.problems?.length ? `: ${u.problems.join("; ")}` : ""}` })),
      ],
      mentions: mentions.sort((a, b) => a.localeCompare(b)),
    };
  }

  /** Saved pipelines by the App they name. */
  private async currentDefinition(userId: string, name: string): Promise<AppDefinition | null> {
    const app = await this.prisma.client.app.findUnique({ where: { userId_name: { userId, name } } });
    if (!app?.currentVersionId) return null;
    const version = await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } });
    return version ? readAppSource(version.source) : null;
  }

  /** Two Apps can't share a name: their pipelines name them. */
  private async unique<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException("There is already an App with this name");
      }
      throw error;
    }
  }
}

function parseApp(source: string): AppDefinition {
  const { definition, errors } = checkAppSource(source);
  if (definition) return definition;
  const refusal: AppSaveRefusal = { message: errors.some((e) => !e.path) ? "The App isn't valid YAML" : "The App isn't valid", errors };
  throw new BadRequestException(refusal);
}

/** The draft from items, with a few of each field's values. */
function drafted(items: Item[]): DraftTypeView {
  const type = draftType(items);
  if (!type) throw new UnprocessableEntityException("Nothing to draft from: no list of items, or no field that tells them apart");
  const examples: Record<string, string[]> = {};
  for (const name of Object.keys(type.fields)) {
    const values = items.map((item) => entityValueAt(item, name)).filter((v) => v !== undefined && v !== null && v !== "");
    examples[name] = [...new Set(values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))))]
      .slice(0, 3)
      .map((v) => v.slice(0, 80));
  }
  return { type, samples: items.length, source: stringify({ Item: authoredType(type) }, { lineWidth: 0 }), examples };
}

/** A type as one would write it: without the defaults (required: false, mine: false). */
function authoredType(type: DataType): Item {
  return {
    ...(type.description ? { description: type.description } : {}),
    key: type.key,
    ...(type.title ? { title: type.title } : {}),
    fields: Object.fromEntries(
      Object.entries(type.fields).map(([name, field]) => [
        name,
        {
          type: field.type,
          ...(field.label ? { label: field.label } : {}),
          ...(field.required ? { required: true } : {}),
          ...(field.mine ? { mine: true } : {}),
          ...(field.values ? { values: field.values } : {}),
          ...(field.currency ? { currency: field.currency } : {}),
        },
      ]),
    ),
  };
}

function isObjectList(value: unknown): value is Item[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => v && typeof v === "object" && !Array.isArray(v));
}

function toJson(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

/** M39-T3: is a saved pipeline one of the App's? By the id its version was saved with, else (before M39) by name. */
function belongsTo(definition: CompiledDefinition, appId: string | null, name: string): boolean {
  return definition.refs?.appId && appId ? definition.refs.appId === appId : definition.app === name;
}

/** The pipelines an App's buttons run (its pages' actions), by the names written. */
function buttonRuns(definition: AppDefinition): string[] {
  return [...new Set(definition.pages.flatMap((p) => ("actions" in p ? p.actions.map((a) => a.run) : [])))];
}
