import {
  apps as appResources,
  appTypes,
  collections as collectionResources,
  dataItems,
  documents as documentResources,
  pipelines as pipelineResources,
  Prisma,
  recipes as recipeResources,
  StormSystemAppError,
  topics as topicResources,
  unfinishedRuns,
} from "@realentity/storm-db";
import {
  appMap,
  appParts,
  namedCollections,
  namedDocuments,
  namedPipelines,
  namedRecipes,
  namedTopics,
  namedTypes,
  type AppRefs,
  type BundleOutsideView,
  readPipelineRef,
  shownPipeline,
  type CompileResult,
  type DefinitionRefs,
  type HeldTypeIds,
  type ReferenceConflictView,
  type AppMapView,
  type AppDataActionView,
  type AppPausedView,
  checkAppSource,
  definitionToSource,
  entityValueAt,
  appAcronym,
  isAcronym,
  readAppSource,
  setAppProperty,
  isSystemAppKey,
  SYSTEM_APPS,
  systemAppDefinition,
  systemAppOfAcronym,
  type SystemAppKey,
  type SystemAppView,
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
import { dataIssues, diffApps, draftField, draftMapping, leafValues, PipelineCompiler, type CompileContext } from "@realentity/storm-steps";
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
import {
  boundChanges,
  keptAsHeld,
  pipelineNamed,
  resolvePipelineRefs,
  type HeldPipelineRefs,
  type PipelineRow,
  type RefScope,
  type ResolvedPipelineRefs,
} from "./pipeline-refs";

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
    private readonly files: AppFilesService,
    private readonly bindings: BindingsService,
    private readonly uses: AppUsesService,
  ) {}

  /** The App a pipeline names (`app:`, M74-T2c1: by its acronym), for the compiler; nothing for a pipeline outside any App. */
  async contextFor(userId: string, pipeline: unknown): Promise<CompileContext> {
    const acronym = pipeline && typeof pipeline === "object" ? (pipeline as { app?: unknown }).app : undefined;
    if (typeof acronym !== "string") return {};
    const found = await this.byAcronym(userId, acronym.trim());
    return found ? { app: found.definition } : {};
  }

  /**
   * M34-T4: what the entities' sources give that their types don't name: a draft field each (in at least two
   * entities), the most common first.
   */
  async drift(userId: string, appId: string): Promise<AppDriftView[]> {
    const version = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId }))?.version;
    if (!version) throw new NotFoundException();
    const definition = readAppSource(version.source);
    const drift: AppDriftView[] = [];
    const ids = await appTypes.ids(this.prisma.client, { userId }, { kind: "app", id: appId });
    for (const [typeName, type] of Object.entries(definition.types)) {
      const typeId = ids.tryType(typeName);
      if (type.mine || typeId === null) continue;
      const rows = await dataItems.list(this.prisma.client, { userId }, { typeId }, { removed: false, order: "lastSeen", take: 1000 });
      const fields = new Map<string, unknown[]>();
      for (const row of rows) {
        for (const [name, values] of leafValues(row.value)) {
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
    const app = await appResources.get(this.prisma.client, { userId }, { kind: "app", id: appId });
    const version = await appResources.versions.get(this.prisma.client, { userId }, app.currentVersionId!);
    const document = parseDocument(version.source);
    const { required: _, mine: __, ...authored } = found.suggested;
    document.setIn(["types", type, "fields", field], document.createNode(authored, { flow: true }));
    return this.save(userId, appId, document.toString({ lineWidth: 0 }));
  }

  /** M34: the user's Apps as they are, for the builder. */
  async definitions(userId: string): Promise<AppDefinition[]> {
    const saved = await appResources.listCurrent(this.prisma.client, { userId }, { orderBy: { name: "asc" } });
    return saved.map(({ version }) => readAppSource(version.source));
  }

  /**
   * M34: an App's id, name, current YAML and its pipelines' current definitions, for a chat about it; M72-T10: with their
   * ids by (M74-T7b) their acronyms, and the App's acronym.
   */
  async forBuilder(
    userId: string,
    appId: string,
  ): Promise<{ name: string; acronym: string; source: string; pipelines: CompiledDefinition[]; pipelineIds: Record<string, string> }> {
    const { app, version } = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId })) ?? {};
    if (!app || !version) throw new NotFoundException();
    const saved = await pipelineResources.listCurrent(this.prisma.client, { userId });
    const own = saved
      .map(({ pipeline, version: v }) => ({ pipelineId: pipeline.pipelineId, acronym: pipeline.acronym, definition: v.definition as unknown as CompiledDefinition }))
      .filter(({ definition }) => belongsTo(definition, app.appId));
    return {
      name: app.name,
      acronym: app.acronym,
      source: version.source,
      pipelines: own.map((p) => p.definition),
      pipelineIds: Object.fromEntries(own.map((p) => [p.acronym, p.pipelineId])),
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
    const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId });
    if (!app) throw new NotFoundException();
    const pipelines = (await this.list(userId)).find((a) => a.appId === appId)?.pipelines ?? [];
    if (pipelines.length > 0) {
      const names = pipelines.map((p) => `"${p.name}"`).join(", ");
      throw new ConflictException(`${names} ${pipelines.length === 1 ? "belongs" : "belong"} to "${app.name}": delete or move ${pipelines.length === 1 ? "it" : "them"} first`);
    }
    await this.files.removeApp(userId, appId);
    // M72-T2: its open draft is discarded with it (kept, never deleted), not left as a new App's.
    await this.prisma.client.$transaction(async (tx) => {
      await tx.appDraft.updateMany({ where: { appId, status: "open" }, data: { status: "discarded" } });
      await appResources.delete(tx, { userId }, { kind: "app", id: appId });
    });
  }

  /**
   * M34, M74-T2c1: the App with that acronym, with its id and current version's definition (with its acronym, as the
   * compiler matches it); null when there is none, or it isn't saved. M77-T2: one of Storm's own, with the definition
   * its pipelines compile against (no types), made if the user hasn't got it.
   */
  async byAcronym(userId: string, acronym: string): Promise<{ appId: string; definition: AppDefinition } | null> {
    const system = systemAppOfAcronym(acronym);
    if (system) return { appId: (await appResources.system(this.prisma.client, { userId }, system)).appId, definition: systemAppDefinition(system) };
    const found = isAcronym(acronym) ? await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", acronym, scope: { userId } }) : null;
    return found?.version ? { appId: found.app.appId, definition: { ...readAppSource(found.version.source), acronym: found.app.acronym } } : null;
  }

  /**
   * M74-T3: what a file names outside itself, as its save would bind it: each reference (a button's `run:`, run.finished,
   * flow.later) read as `pipelineNamed` reads it, the file's own pipelines first, so one of the file is never outside;
   * each use by the App of its acronym that has its type. `appId`: the App the file's App replaces (null: a new one).
   */
  async outsideOf(
    userId: string,
    file: {
      appId: string | null;
      app: AppDefinition | null;
      pipelines: { title: string; acronym: string; inApp: boolean; definition: CompiledDefinition }[];
    },
  ): Promise<BundleOutsideView[]> {
    const FILE_APP = file.appId ?? "\u0000the file's App";
    const apps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, acronym: true, name: true } });
    const scopeApps = new Map(apps.map((a) => [a.acronym, a.appId]));
    const own = file.app ? appAcronym(file.app) : null;
    if (own) scopeApps.set(own, FILE_APP);
    const inFile = (i: number) => `\u0000file:${i}`;
    const rows: PipelineRow[] = [
      // M77-T3c2: one of another App of the user's is in that one (every pipeline is in an App).
      ...file.pipelines.map((p, i) => ({ pipelineId: inFile(i), name: p.title, acronym: p.acronym, appId: p.inApp ? FILE_APP : (p.definition.refs?.appId ?? "\u0000none") })),
      ...(await this.savedPipelines(userId)),
    ];
    // Only a saved pipeline is outside the file (its own are skipped), and a saved one's App is always the user's.
    const titleOf = (row: PipelineRow) => shownPipeline({ name: row.name, app: apps.find((a) => a.appId === row.appId)! });
    const outside: BundleOutsideView[] = [];
    const look = (refs: readonly string[], from: string, appId: string | null) => {
      for (const ref of refs) {
        if (!readPipelineRef(ref)) continue;
        const found = pipelineNamed(ref, { appId, apps: scopeApps }, rows);
        if (found?.pipelineId.startsWith("\u0000")) continue;
        outside.push({ kind: "pipeline", ref, from, found: found ? { id: found.pipelineId, title: titleOf(found) } : null });
      }
    };
    if (file.app) look(buttonRuns(file.app), file.app.title, FILE_APP);
    for (const p of file.pipelines) look(namedPipelines(p.definition), p.title, p.inApp ? FILE_APP : null);
    for (const use of Object.values(file.app?.uses ?? {})) {
      const ref = `${use.from.app}/${use.from.type}`;
      if (use.from.app === own || outside.some((o) => o.kind === "type" && o.ref === ref)) continue;
      const app = await this.byAcronym(userId, use.from.app);
      const fits = app !== null && Object.hasOwn(app.definition.types, use.from.type);
      outside.push({ kind: "type", ref, from: file.app!.title, found: fits ? { id: app.appId, title: `${app.definition.title} · ${use.from.type}` } : null });
    }
    return outside;
  }

  /** M72-T10: the user's App of that id, with its current version's definition; null when there is none. */
  async byId(userId: string, appId: string): Promise<{ appId: string; definition: AppDefinition } | null> {
    const { app, version } = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId })) ?? {};
    return app && version ? { appId: app.appId, definition: { ...readAppSource(version.source), acronym: app.acronym } } : null;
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
    app?: { appId: string; acronym: string } | null,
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
      parsed = app ? { ...parsed, app: app.acronym } : rest;
    }
    const result = this.compiler.compile(parsed, await this.contextFor(userId, parsed));
    if (result.ok) {
      // M74-T6a2: the topics it names, by id; one the user hasn't got refuses it.
      const topics = await topicResources.byAcronyms(this.prisma.client, { userId }, namedTopics(result.definition).map((n) => n.acronym));
      const missing = namedTopics(result.definition).filter((n) => !topics.some((t) => t.acronym === n.acronym));
      if (missing.length > 0) {
        return { ok: false, errors: missing.map((n) => ({ path: n.path, message: `You have no topic "${n.acronym}"` })) };
      }
      // M74-T6b2: the stored documents it names, by id; one the user hasn't got yet is a warning (decided 2026-12-09: an
      // example names one before it is uploaded), held by none: a run takes the user's of that acronym then.
      const namedDocs = namedDocuments(result.definition);
      const documents = await documentResources.byAcronyms(this.prisma.client, { userId }, namedDocs.map((n) => n.acronym));
      for (const n of namedDocs.filter((d) => !documents.some((held) => held.acronym === d.acronym))) {
        result.warnings.push({ path: n.path, message: `You have no document "${n.acronym}" yet: upload it before a run uses it` });
      }
      // M74-T6c2: the site recipes it reads with, by id; one the user hasn't got yet is a warning (an example names its
      // recipe before it is taught or imported), held by none: a run takes the user's of that acronym then.
      const namedRecs = namedRecipes(result.definition);
      const recipes = await recipeResources.byAcronyms(this.prisma.client, { userId }, namedRecs.map((n) => n.acronym));
      for (const n of namedRecs.filter((r) => !recipes.some((held) => held.acronym === r.acronym))) {
        result.warnings.push({
          path: n.path,
          message: `You have no recipe "${n.acronym}" yet: teach it or import it on the Recipes page before a run uses it`,
        });
      }
      // M74-T6d2: the collections it names that are there, by id; one not made yet is fine (its first run makes it),
      // held by none: a run takes the user's of that acronym then.
      const collections = await collectionResources.byAcronyms(this.prisma.client, { userId }, namedCollections(result.definition).map((n) => n.acronym));
      // M39-T2: what it names, by id; a pipeline it names that is bound to none is a warning (M72-T10: it starts none).
      const { refs, unbound, questions } = await this.refsOf(userId, result.definition, held, chosen, app?.appId);
      if (topics.length > 0) refs.topics = Object.fromEntries(topics.map((t) => [t.acronym, t.topicId]));
      if (documents.length > 0) refs.documents = Object.fromEntries(documents.map((d) => [d.acronym, d.documentId]));
      if (recipes.length > 0) refs.recipes = Object.fromEntries(recipes.map((r) => [r.acronym, r.recipeId]));
      if (collections.length > 0) refs.collections = Object.fromEntries(collections.map((c) => [c.acronym, c.collectionId]));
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
    const pipelines = await pipelineResources.listCurrent(this.prisma.client, { userId }, {
      where: { pipelineId: { notIn: [pipelineId, ...(going.pipelineIds ?? [])] } },
    });
    const followers: string[] = [];
    for (const { pipeline, version } of pipelines) {
      const definition = version.definition as unknown as CompiledDefinition | undefined;
      const names = Object.entries(definition?.refs?.pipelines ?? {}).filter(([, id]) => id === pipelineId).map(([name]) => name);
      if (names.length === 0 || !definition) continue;
      const how = namedPipelines({ trigger: definition.trigger, steps: [] }).some((n) => names.includes(n)) ? "its trigger" : "a flow.later step";
      followers.push(`"${pipeline.name}" (${how})`);
    }
    const apps = await appResources.listCurrent(this.prisma.client, { userId }, { where: going.appId ? { appId: { not: going.appId } } : {} });
    for (const { app, version } of apps) {
      const refs = version.refs as AppRefs | null | undefined;
      if (Object.values(refs?.pipelines ?? {}).includes(pipelineId)) followers.push(`a button of "${app.name}"`);
    }
    return followers;
  }

  /** The titles of the user's saved pipelines now, by id: what a binding is said with. */
  async pipelineTitles(userId: string): Promise<Record<string, string>> {
    const pipelines = await pipelineResources.list(this.prisma.client, { userId }, {
      where: { currentVersionId: { not: null } },
      select: { pipelineId: true, name: true },
    });
    return Object.fromEntries(pipelines.map((p) => [p.pipelineId, p.name]));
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
    chosenAppId?: string,
  ): Promise<{ refs: DefinitionRefs } & Omit<ResolvedPipelineRefs, "pipelines">> {
    const scope = await this.refScope(userId, null);
    const appId = chosenAppId ?? (definition.app ? scope.apps.get(definition.app) : undefined) ?? null;
    const { pipelines, ...rest } = resolvePipelineRefs(namedPipelines(definition), held, await this.savedPipelines(userId), { ...scope, appId }, chosen);
    const types = appId ? await this.heldTypes(userId, appId, definition) : {};
    return { refs: { ...(appId ? { appId } : {}), pipelines, ...(Object.keys(types).length > 0 ? { types } : {}) }, ...rest };
  }

  /**
   * M74-T5c: the App's types a definition names, each with its id and all its fields' and states' ids, as the App keeps
   * them now: what its runs take only while they are still those. A use of another App's type isn't the App's.
   */
  private async heldTypes(userId: string, appId: string, definition: CompiledDefinition): Promise<Record<string, HeldTypeIds>> {
    const named = namedTypes(definition);
    const kept = await appTypes.list(this.prisma.client, { userId }, { kind: "app", id: appId });
    return Object.fromEntries(
      kept
        .filter((t) => named.includes(t.acronym))
        .map((t) => [
          t.acronym,
          { id: t.id, fields: Object.fromEntries(t.fields.map((f) => [f.acronym, f.id])), states: Object.fromEntries(t.states.map((s) => [s.acronym, s.id])) },
        ]),
    );
  }

  /**
   * M39-T2: the pipelines an App's buttons run (its pages' actions), by id. M72-T10: as `resolvePipelineRefs` binds
   * them against the version before (`held`) and the user's choice.
   */
  async appRefsOf(
    userId: string,
    appId: string | null,
    definition: AppDefinition,
    held: HeldPipelineRefs | null = null,
    chosen: Readonly<Record<string, string | null>> = {},
  ): Promise<{ refs: AppRefs } & Omit<ResolvedPipelineRefs, "pipelines">> {
    const scope = await this.refScope(userId, appId);
    const { pipelines, ...rest } = resolvePipelineRefs(buttonRuns(definition), held, await this.savedPipelines(userId), scope, chosen);
    return { refs: { pipelines }, ...rest };
  }

  /** The user's saved pipelines, what a reference may be bound to. */
  private savedPipelines(userId: string): Promise<PipelineRow[]> {
    return pipelineResources.list(this.prisma.client, { userId }, {
      where: { currentVersionId: { not: null } },
      select: { pipelineId: true, name: true, acronym: true, appId: true },
    });
  }

  /** M74-T2c2: where a text in this App (null: none) reads its references. */
  private async refScope(userId: string, appId: string | null): Promise<RefScope> {
    const apps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, acronym: true } });
    return { appId, apps: new Map(apps.map((a) => [a.acronym, a.appId])) };
  }

  /**
   * M72-T10: what a save of several (Save all, an import) wrote, bound among itself: the App's buttons and the
   * pipelines' triggers and flow.laters that name one of `saved` (by acronym, M74-T2c2) and are bound to none hold it by
   * id, as the App is saved ahead of its pipelines and a trigger can name one further down. Only the versions this save
   * made: nothing else binds itself to them (references by id).
   */
  async bindWithin(userId: string, appId: string | null, saved: readonly string[]): Promise<void> {
    const client = this.prisma.client;
    const owner = { userId };
    const rows = await this.savedPipelines(userId);
    const unboundIn = (named: string[], refs: Record<string, string>, scope: RefScope) =>
      Object.fromEntries(
        named.flatMap((name) => {
          const match = pipelineNamed(name, scope, rows);
          return match && saved.includes(match.pipelineId) && !Object.hasOwn(refs, name) ? [[name, match.pipelineId]] : [];
        }),
      );
    const appVersion = appId ? ((await appResources.tryCurrent(client, owner, { kind: "app", id: appId }))?.version ?? null) : null;
    if (appVersion) {
      const refs = (appVersion.refs as AppRefs | null)?.pipelines ?? {};
      const bound = unboundIn(buttonRuns(appVersion.definition as unknown as AppDefinition), refs, await this.refScope(userId, appId));
      if (Object.keys(bound).length > 0) {
        await appResources.versions.update(client, owner, appVersion.appVersionId, { refs: toJson({ pipelines: { ...refs, ...bound } }) });
      }
    }
    const pipelines = await pipelineResources.listCurrent(client, owner, { where: { pipelineId: { in: [...saved] } } });
    for (const { version } of pipelines) {
      const definition = version.definition as unknown as CompiledDefinition;
      const refs = definition.refs?.pipelines ?? {};
      const bound = unboundIn(namedPipelines(definition), refs, await this.refScope(userId, definition.refs?.appId ?? null));
      if (Object.keys(bound).length > 0) {
        await pipelineResources.versions.update(client, owner, version.pipelineVersionId, {
          definition: toJson({ ...definition, refs: { ...definition.refs, pipelines: { ...refs, ...bound } } }),
        });
      }
    }
  }

  /** The user's Apps, by name, Storm's own (M77-T2b) among them: no text, no version, no types; theirs is their page. */
  async list(userId: string): Promise<AppSummaryView[]> {
    // By title; two of one title (the user's "Topics" beside Storm's) always in one order, by acronym.
    const apps = await appResources.list(this.prisma.client, { userId }, { orderBy: [{ name: "asc" }, { acronym: "asc" }] });
    const pipelines = await pipelinesByApp(this.prisma.client, userId);
    const versions = await appResources.versions.list(this.prisma.client, { userId }, {
      where: { appVersionId: { in: apps.flatMap((a) => (a.currentVersionId ? [a.currentVersionId] : [])) } },
    });
    const counts = await dataItems.counts(this.prisma.client, { userId }, apps.map((a) => a.appId), { removed: false });
    return apps.map((app) => {
      const version = versions.find((v) => v.appVersionId === app.currentVersionId);
      const definition = version ? readAppSource(version.source) : undefined;
      const system = app.systemKey && isSystemAppKey(app.systemKey) ? app.systemKey : null;
      return {
        appId: app.appId,
        name: app.name,
        acronym: app.acronym,
        icon: system ? SYSTEM_APPS[system].icon : (definition?.icon ?? "list"),
        // Row 54: Storm's own are a group of their own, not the user's categories.
        category: system ? null : (definition?.category ?? null),
        version: version?.version ?? null,
        types: Object.keys(definition?.types ?? {}).map((name) => ({
          name,
          entities: counts.find((c) => c.appId === app.appId && c.type === name)?.count ?? 0,
        })),
        pipelines: pipelines.get(app.appId) ?? [],
        example: (app.example as { id?: string } | null)?.id ?? null,
        system,
      };
    });
  }

  /** M77-T2b: one of Storm's own Apps, for its page, with its pipelines; made if the user hasn't got it. */
  async system(userId: string, key: SystemAppKey): Promise<SystemAppView> {
    const app = await appResources.system(this.prisma.client, { userId }, key);
    const { title, description, icon } = SYSTEM_APPS[key];
    return { appId: app.appId, key, title, description, icon, pipelines: (await pipelinesByApp(this.prisma.client, userId)).get(app.appId) ?? [] };
  }

  async get(userId: string, appId: string): Promise<AppDetailView> {
    const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId }, {
      include: { versions: { orderBy: { version: "desc" } } },
    });
    if (!app) throw new NotFoundException();
    const current = app.versions.find((v) => v.appVersionId === app.currentVersionId);
    if (!current) throw new NotFoundException();
    const source = current.source;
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
      const app = await appResources.get(this.prisma.client, { userId }, { kind: "app", id: appId });
      if (paused !== (app.pausedAt !== null)) await appResources.update(this.prisma.client, { userId }, { kind: "app", id: appId }, { pausedAt: paused ? new Date() : null });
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
    const saved = await pipelineResources.listCurrent(this.prisma.client, { userId }, { where: { pipelineId: { in: ids } } });
    const entities = Object.fromEntries(detail.types.map((t) => [t.name, t.entities]));
    return appMap(
      detail.definition,
      detail.pipelines.flatMap((p) => {
        const found = saved.find((x) => x.pipeline.pipelineId === p.pipelineId);
        return found ? [{ ...p, acronym: found.pipeline.acronym, definition: found.version.definition as unknown as CompiledDefinition }] : [];
      }),
      entities,
      // M66-T4: its uses, each by the App and type chosen for it.
      Object.fromEntries((await this.uses.of(userId, appId)).map((u) => [u.name, u.source ? `${u.source.app} › ${u.source.typeTitle}` : null])),
    );
  }

  /** `pipelines` (M72-T10): its buttons' pipelines as chosen, by id. */
  async create(userId: string, source: string, pipelines: Readonly<Record<string, string | null>> = {}): Promise<AppDetailView> {
    const appId = await this.prisma.transaction(() => this.createNow(userId, source, pipelines));
    return this.get(userId, appId);
  }

  private async createNow(userId: string, source: string, pipelines: Readonly<Record<string, string | null>>): Promise<string> {
    const written = parseApp(source);
    const refs = toJson((await this.appRefsOf(userId, null, written, null, pipelines)).refs);
    const appId = await this.unique(() =>
      this.prisma.client.$transaction(async (tx) => {
        // M74: its acronym as its text asks, if free, else made from its title, free among the user's Apps; never
        // changed after. M74-T2c1: written into its text.
        const app = await appResources.create(tx, { userId }, { name: written.title }, written.acronym);
        const signature = { kind: "app", id: app.appId } as const;
        const { definition, text } = withAcronym(written, source, app.acronym);
        const version = await appResources.versions.create(tx, { userId }, signature, { version: 1, definition: toJson(definition), source: text, refs });
        await appResources.update(tx, { userId }, signature, { currentVersionId: version.appVersionId });
        // M74-T4a: its types, fields and states get their ids.
        await appTypes.keep(tx, { userId }, signature, appParts(definition));
        return app.appId;
      }),
    );
    await keepSavePoint(this.prisma, userId, appId, true);
    // M50: a slot one of the user's credentials alone fits is filled; the others wait for the user.
    await this.bindings.fillWhereOneFits(userId, { appId }, written.needs ?? {});
    // M66: its uses filled by the App and type they name, and other Apps' uses by this one.
    await this.uses.fillWhereNamed(userId, appId, null);
    return appId;
  }

  /**
   * The next version. Every pipeline of the App is compiled against it first: one that no longer compiles refuses the
   * save, named with its errors. `savedWith`: the pipelines (by id, M74-T2c3) the caller saves with it, in one
   * transaction, whose next versions it compiled against this one: what is saved of them now doesn't count (a field
   * renamed with the pipeline that uses it, M72-T4). It never changes the App's data: one that the data doesn't allow
   * is refused, whoever saves it (M72-T7e). All of it in one transaction with the App to itself: none of its data
   * changes between that check and the new version.
   */
  save(userId: string, appId: string, source: string, saved: SavedApp = {}): Promise<AppDetailView> {
    return savingApp(this.prisma, userId, appId, () => this.saveNow(userId, appId, source, saved));
  }

  private async saveNow(userId: string, appId: string, written: string, { savedWith = [], pipelines = {}, keep = false }: SavedApp): Promise<AppDetailView> {
    const { app, version: current } = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId })) ?? {};
    // M77: Storm's own have no text to save over.
    if (app?.kind === "SYSTEM") throw new StormSystemAppError(app.name, "edited");
    if (!app || !current) throw new NotFoundException();
    // M74-T2c1: its acronym never changes: a text without one gets it, one with another is refused.
    const { definition, text: source } = withAcronym(keptAcronym(parseApp(written), app.acronym), written, app.acronym);
    const previous = readAppSource(current.source);
    // M72-T10: its buttons' pipelines held by id: one named otherwise, or bound since, is asked first (a save of several
    // keeps it as held instead, and says so); one chosen otherwise is a change of its own, though the text is the same.
    const heldRefs = (current.refs as AppRefs | null)?.pipelines ?? {};
    const resolved = await this.appRefsOf(userId, appId, definition, { named: buttonRuns(previous), refs: heldRefs }, pipelines);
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
    const names = await this.pipelineTitles(userId);
    const changes = [...diffApps(previous, definition), ...boundChanges(heldRefs, appRefs.pipelines, names)];
    if (changes.length === 0) throw new UnprocessableEntityException("No changes compared to the current version");
    changes.push(...kept);

    const refusal = await this.refusalOf(userId, { appId, acronym: app.acronym, title: app.name, definition: previous }, definition, savedWith);
    if (refusal) throw new ConflictException(refusal);
    await keepSavePoint(this.prisma, userId, appId);
    const refs = toJson(appRefs);
    await this.unique(() =>
      this.prisma.client.$transaction(async (tx) => {
        const signature = { kind: "app", id: appId } as const;
        const version = await appResources.versions.create(tx, { userId }, signature, {
          version: current.version + 1,
          definition: toJson(definition),
          source,
          changeSummary: changes.join("\n"),
          refs,
        });
        await appResources.update(tx, { userId }, signature, { currentVersionId: version.appVersionId, name: definition.title });
        // M74-T4a: a new type, field or state gets an id, a kept one keeps its own, one removed goes.
        await appTypes.keep(tx, { userId }, signature, appParts(definition));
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
    saved: { appId: string; acronym: string; title: string; definition: AppDefinition },
    definition: AppDefinition,
    savedWith: readonly string[] = [],
  ): Promise<AppSaveRefusal | null> {
    const broken = (await this.brokenPipelines(userId, saved.appId, saved.acronym, definition)).filter((p) => !savedWith.includes(p.pipelineId));
    if (broken.length > 0) {
      return {
        message: `It would break ${broken.length === 1 ? `"${broken[0].name}"` : `${broken.length} pipelines`}: change ${broken.length === 1 ? "it" : "them"} first, or keep what they use`,
        errors: broken.flatMap((p) => p.errors.map((e) => ({ path: `${p.name}: ${e.path || "(pipeline)"}`, message: e.message }))),
        pipelines: broken,
      };
    }
    const errors = await this.dataIssuesOf(userId, saved.appId, saved.definition, definition);
    return errors.length > 0 ? { message: `The data saved in "${saved.title}" doesn't allow this change`, errors } : null;
  }

  /** M66-T4: other Apps' uses a version of this App would no longer fit: said, and a save asks first. */
  usesBrokenBy(userId: string, appId: string, definition: AppDefinition): Promise<AppUsedByView[]> {
    return this.uses.brokenBy(userId, appId, definition);
  }

  /** M72-T7e: why the saved data of this App doesn't allow a version of it, entities no longer in their source too. Read only. */
  dataIssuesOf(userId: string, appId: string, before: AppDefinition, after: AppDefinition): Promise<AppIssue[]> {
    return dataIssues(before, after, readItems(this.prisma.client, { userId }, appId));
  }

  /**
   * M35-T1: a draft checked while it is edited, nothing saved: its problems with their lines; of an App's draft, also its
   * pipelines compiled against it (what Save would refuse) and what it changes.
   */
  async check(userId: string, { source, appId, bindings }: AppCheckRequest): Promise<AppCheckView> {
    const app = appId ? await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId }) : null;
    if (appId && !app) throw new NotFoundException();
    const { definition: written, errors } = checkAppSource(source);
    if (!written) return { ok: false, errors, pipelines: [], changes: [], usedBy: [], data: [], buttons: {}, asked: [] };
    // M74-T2c1: a saved App's acronym never changes; a text that leaves it out keeps it.
    if (app && written.acronym !== undefined && written.acronym !== app.acronym) {
      return { ok: false, errors: [acronymKept(app.acronym)], pipelines: [], changes: [], usedBy: [], data: [], buttons: {}, asked: [] };
    }
    const definition = app ? { ...written, acronym: app.acronym } : written;
    const current = app?.currentVersionId ? await appResources.versions.tryGet(this.prisma.client, { userId }, app.currentVersionId) : null;
    const pipelines = await this.brokenPipelines(userId, app?.appId ?? null, app?.acronym ?? appAcronym(definition), definition);
    const before = current && app ? { ...readAppSource(current.source), acronym: app.acronym } : null;
    // M72-T10: its buttons' pipelines, as a save would bind them (with what was picked), and what it would ask.
    const heldRefs = (current?.refs as AppRefs | null | undefined)?.pipelines ?? {};
    const resolved = await this.appRefsOf(userId, app?.appId ?? null, definition, before ? { named: buttonRuns(before), refs: heldRefs } : null, bindings?.pipelines);
    const names = await this.pipelineTitles(userId);
    const changes = before ? [...diffApps(before, definition), ...boundChanges(heldRefs, resolved.refs.pipelines, names)] : [];
    // M66-T4: other Apps' uses it would no longer fit: said, and Save asks first.
    const usedBy = app ? await this.usesBrokenBy(userId, app.appId, definition) : [];
    // M72-T7e: what its data doesn't allow: Save refuses it.
    const data = app && before ? await this.dataIssuesOf(userId, app.appId, before, definition) : [];
    return {
      ok: pipelines.length === 0 && data.length === 0,
      errors: [],
      pipelines,
      changes,
      usedBy,
      data,
      buttons: resolved.refs.pipelines,
      asked: resolved.questions.map((q) => q.message),
    };
  }

  async entities(userId: string, appId: string, typeName: string, query: EntityQuery): Promise<EntityListView> {
    const { app, version } = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId })) ?? {};
    const definition = version ? readAppSource(version.source) : undefined;
    const dataType: DataType | undefined = definition && Object.hasOwn(definition.types, typeName) ? definition.types[typeName] : undefined;
    const typeId = app ? (await appTypes.ids(this.prisma.client, { userId }, { kind: "app", id: app.appId })).tryType(typeName) : null;
    if (!app || !definition || !dataType || typeId === null) throw new NotFoundException();
    const [scope, removed] = [{ typeId }, { removed: !!query.removed }];
    const [rows, total] = await Promise.all([
      dataItems.list(this.prisma.client, { userId }, scope, { ...removed, order: "firstSeen", skip: query.offset, take: query.limit }),
      dataItems.count(this.prisma.client, { userId }, scope, removed),
    ]);
    return {
      app: definition.title,
      type: typeName,
      dataType,
      total,
      entities: rows.map((row) => ({
        key: row.key,
        value: row.value,
        mine: row.mine,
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

  /** M35-T5: the pipelines of the App with that acronym that wouldn't compile against this definition, but these. */
  async brokenBy(userId: string, acronym: string, definition: AppDefinition, except: string[] = []) {
    const app = isAcronym(acronym) ? await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", acronym, scope: { userId } }) : null;
    return (await this.brokenPipelines(userId, app?.appId ?? null, acronym, definition)).filter((p) => !except.includes(p.pipelineId));
  }

  /**
   * The App's pipelines (M39-T3: by the id their version was saved with) compiled against a version of it, as they
   * name it: by its acronym (M74-T2c1), which a version can't change.
   */
  private async brokenPipelines(userId: string, appId: string | null, acronym: string, definition: AppDefinition) {
    const broken: { pipelineId: string; name: string; errors: AppIssue[] }[] = [];
    for (const pipeline of await this.ownPipelines(userId, appId)) {
      const result = this.compiler.compileText(definitionToSource({ ...pipeline.compiled, app: acronym }), { app: { ...definition, acronym } });
      if (!result.ok) broken.push({ pipelineId: pipeline.pipelineId, name: pipeline.name, errors: result.errors });
    }
    return broken;
  }

  /** The saved pipelines of an App, as their current versions hold it. */
  private async ownPipelines(userId: string, appId: string | null) {
    const saved = await pipelineResources.listCurrent(this.prisma.client, { userId });
    return saved.flatMap(({ pipeline, version }) => {
      const compiled = version.definition as unknown as CompiledDefinition;
      if (!belongsTo(compiled, appId)) return [];
      return [{ pipelineId: pipeline.pipelineId, name: pipeline.name, compiled }];
    });
  }

  /**
   * M72-T7e: what would no longer work without part of the App (`without`: as the save that removes it leaves the App):
   * its pipelines that wouldn't compile, and other Apps' uses that wouldn't fit. `mentions`: its other pipelines whose
   * text names `named`, a use the compiler doesn't follow (a data.map expression, an LLM's fields).
   */
  async usesOf(userId: string, app: { appId: string; acronym: string }, without: AppDefinition, named?: string): Promise<{ issues: AppIssue[]; mentions: string[] }> {
    const broken = await this.brokenPipelines(userId, app.appId, app.acronym, without);
    const usedBy = await this.usesBrokenBy(userId, app.appId, without);
    const word = named ? new RegExp(`(^|[^A-Za-z0-9_$])${named.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_])`) : null;
    const mentions = word
      ? (await this.ownPipelines(userId, app.appId))
          .filter((p) => !broken.some((b) => b.pipelineId === p.pipelineId) && word.test(definitionToSource(p.compiled)))
          .map((p) => p.name)
      : [];
    return {
      issues: [
        ...broken.flatMap((p) => p.errors.map((e) => ({ path: `${p.name}: ${e.path || "(pipeline)"}`, message: e.message }))),
        ...usedBy.map((u) => ({ path: u.app, message: `reads its ${u.typeTitle} (${u.fields.join(", ")})${u.problems?.length ? `: ${u.problems.join("; ")}` : ""}` })),
      ],
      mentions: mentions.sort((a, b) => a.localeCompare(b)),
    };
  }

  /** M74-T2c1: two Apps can't share an acronym (two made at once would). */
  private async unique<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException("There is already an App with this acronym");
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

/** The draft from items, with a few of each field's values and (M75-T5) where each is in an item. */
function drafted(items: Item[]): DraftTypeView {
  const draft = draftMapping(items);
  if (!draft) throw new UnprocessableEntityException("Nothing to draft from: no list of items, or no field that tells them apart");
  const { type } = draft;
  const examples: Record<string, string[]> = {};
  for (const name of Object.keys(type.fields)) {
    const values = items.map((item) => entityValueAt(item, name)).filter((v) => v !== undefined && v !== null && v !== "");
    examples[name] = [...new Set(values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))))]
      .slice(0, 3)
      .map((v) => v.slice(0, 80));
  }
  return { type, samples: items.length, source: stringify({ Item: authoredType(type) }, { lineWidth: 0 }), examples, paths: draft.paths };
}

/** A type as one would write it: without the defaults (required: false, mine: false). */
function authoredType(type: DataType): Item {
  return {
    ...(type.description ? { description: type.description } : {}),
    key: type.key,
    ...(type.title ? { title: type.title } : {}),
    ...(type.titleField ? { titleField: type.titleField } : {}),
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

/** M39-T3: is a saved pipeline one of the App's? By the id its version was saved with (M74-T2c1: only by it). */
function belongsTo(definition: CompiledDefinition, appId: string | null): boolean {
  return appId !== null && definition.refs?.appId === appId;
}

/** M74-T2c1: a saved App's acronym never changes: its text may leave it out, or say the same. */
function keptAcronym(definition: AppDefinition, acronym: string): AppDefinition {
  if (definition.acronym !== undefined && definition.acronym !== acronym) {
    throw new UnprocessableEntityException({ message: "The App isn't valid", errors: [acronymKept(acronym)] } satisfies AppSaveRefusal);
  }
  return definition;
}

function acronymKept(acronym: string): AppIssue {
  return { path: "acronym", message: `an App's acronym never changes: this one's is "${acronym}" (to name it otherwise, change its title)` };
}

/** M74-T2c1: the definition and its text with the App's acronym, written in after its title when the text has none. */
function withAcronym(definition: AppDefinition, source: string, acronym: string): { definition: AppDefinition; text: string } {
  return { definition: { ...definition, acronym }, text: definition.acronym === acronym ? source : acronymWrittenIn(source, acronym) };
}

/**
 * The text with `acronym:` added, and nothing else of it changed: after its title's line (`title:`, or `name:` until
 * T2d), or first in a text written as JSON. A text neither fits is written anew, as the designer does.
 */
export function acronymWrittenIn(source: string, acronym: string): string {
  const json = /^(\s*\{)/.exec(source);
  const lines = source.split("\n");
  const at = lines.findIndex((line) => /^(title|name):/.test(line));
  let text: string | null = null;
  if (json) text = `${json[1]}"acronym":${JSON.stringify(acronym)},${source.slice(json[1].length)}`;
  else if (at >= 0) text = [...lines.slice(0, at + 1), `acronym: ${acronym}${lines[at].endsWith("\r") ? "\r" : ""}`, ...lines.slice(at + 1)].join("\n");
  // A title on more than one line, or nothing to put it after: written anew.
  return text !== null && checkAppSource(text).definition?.acronym === acronym ? text : setAppProperty(source, "acronym", acronym);
}

/** The pipelines an App's buttons run (its pages' actions), by the names written. */
function buttonRuns(definition: AppDefinition): string[] {
  return [...new Set(definition.pages.flatMap((p) => ("actions" in p ? p.actions.map((a) => a.run) : [])))];
}
