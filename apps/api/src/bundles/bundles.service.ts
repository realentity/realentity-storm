import {
  checkAppSource,
  definitionToSource,
  freeName,
  freeNames,
  freePipelineAcronyms,
  isAppPackage,
  readAppPackage,
  splitBundle,
  toAppPackage,
  type AppDefinition,
  type AppIssue,
  type BundleCheckView,
  type BundleDocument,
  type BundleMode,
  type BundleRequest,
  type BundleExportView,
  type BundleItemView,
  type CompiledDefinition,
  type ExampleNeed,
  type AppExampleRecord,
  acronymFromTitle,
  appAcronym,
} from "@realentity/storm-shared";
import { apps as appResources, pipelines as pipelineResources, type Prisma } from "@realentity/storm-db";
import { diffApps, diffDefinitions } from "@realentity/storm-steps";
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { parse as parseYaml } from "yaml";
import { AppsService } from "../apps/apps.service";
import { PrismaService } from "../database/prisma.service";
import { SAVE_MS } from "../apps/app-lock";
import { NO_APP, PipelinesService } from "../pipelines/pipelines.service";
import { EXAMPLE_FILES, fingerprintOf, type ExampleFiles } from "./example-files";

/** Row 50: what a save of a file is asked besides it: checked before anything is saved, done in its transaction. */
export interface SaveHooks {
  /** Throws to refuse the save, with the file's check. */
  guard?: (view: BundleCheckView) => void;
  /** After the file is saved, in the same transaction: the saved ids are in the view. */
  saved?: (view: BundleCheckView) => Promise<void>;
}

/**
 * M35-T5: Apps and pipelines in and out as YAML files: an App with its pipelines in one structured file (app-package.ts),
 * or documents with `---` between them, as files exported earlier have them. A file is checked whole before anything is saved: its App,
 * each of its pipelines against that App (or the one they name that the user has), and the user's pipelines of that App it
 * leaves out. Then the App first (its pipelines compile against it), then the pipelines. When some of it is there by
 * name the user chooses: `update` gives each its next version (one that is the same is left as it is), `copy` installs
 * the file under free names.
 */
@Injectable()
export class BundlesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly apps: AppsService,
    private readonly pipelines: PipelinesService,
    @Inject(EXAMPLE_FILES) private readonly examples: ExampleFiles,
  ) {}

  async check(userId: string, text: string, mode?: BundleMode, acronym?: string): Promise<BundleCheckView> {
    return (await this.read(userId, text, mode, acronym)).view;
  }

  async save(userId: string, { text, mode, example, acronym }: BundleRequest, hooks: SaveHooks = {}): Promise<BundleCheckView> {
    const { view, app, pipelines, setup } = await this.read(userId, text, mode, acronym);
    if (!view.ok) throw new BadRequestException({ message: "The file has problems: nothing was saved", ...view });
    if (!mode && view.items.some((i) => i.id !== null)) {
      throw new ConflictException({ message: "Some of this file is here already: choose to update it or to install a copy", ...view });
    }
    hooks.guard?.(view);
    // All of the file or none of it: an App never stays without the pipelines it came with.
    await this.prisma.transaction(async () => {
      if (app) {
        const item = view.items.find((i) => i.kind === "app")!;
        if (item.action === "create") {
          item.id = (await this.apps.create(userId, app.source)).appId;
          // M40-T2: installed from an example, or a file saying what to set up: kept with it, for its checklist.
          const checklist = example ?? (setup ? { id: fileName(setup.name), needs: setup.needs } : null);
          if (checklist) await appResources.update(this.prisma.client, { userId }, { kind: "app", id: item.id }, { example: checklist });
        } else if (item.action === "update") {
          // Its pipelines in the file were checked against it: their saved versions, replaced next, aren't.
          await this.apps.save(userId, item.id!, app.source, { savedWith: view.items.flatMap((i) => (i.kind === "pipeline" && i.id ? [i.id] : [])), keep: true });
        }
      }
      // M72-T10: those of the file's App go to it by its id.
      const appId = view.items.find((i) => i.kind === "app")?.id;
      // M74-T3: each with its own item, in the file's order: titles may repeat.
      const pipelineItems = view.items.filter((i) => i.kind === "pipeline");
      for (const [index, pipeline] of pipelines.entries()) {
        const item = pipelineItems[index];
        // A save of several asks nothing: what it would ask is kept as held, and said in the version (decided 2026-12-04).
        const options = { ...(pipeline.inApp && appId ? { app: appId } : {}), keep: true };
        if (item.action === "create") item.id = (await this.pipelines.create(userId, pipeline.source, options)).pipelineId;
        else if (item.action === "update") await this.pipelines.addVersion(userId, item.id!, pipeline.source, options);
      }
      // What the file's App and pipelines name of each other, bound among themselves (M72-T10): the App is saved ahead of
      // its pipelines, and a trigger may name one further down.
      const saved = view.items.flatMap((i) => (i.kind === "pipeline" && i.id ? [i.id] : []));
      await this.apps.bindWithin(userId, appId ?? null, saved);
      // Row 50: installed from an example: which pipeline each of its pipelines became, by id, and its file as it was.
      const installed = view.items.find((i) => i.kind === "app");
      if (example && installed?.action === "create" && installed.id) {
        const file = this.examples()[example.id];
        const record: AppExampleRecord = {
          ...example,
          ...(file !== undefined ? { fingerprint: fingerprintOf(file) } : {}),
          pipelines: Object.fromEntries(pipelines.flatMap((p, i) => (p.key && pipelineItems[i]?.id ? [[p.key, pipelineItems[i].id]] : []))),
        };
        await appResources.update(this.prisma.client, { userId }, { kind: "app", id: installed.id }, { example: record as unknown as Prisma.InputJsonValue });
      }
      await hooks.saved?.(view);
    }, SAVE_MS);
    return view;
  }

  /** An App as one file: its YAML as written, its pipelines in it, and what to set up first. */
  async exportApp(userId: string, appId: string): Promise<BundleExportView> {
    const { name, source, pipelines } = await this.apps.forBuilder(userId, appId);
    const sorted = [...pipelines].sort((a, b) => a.title.localeCompare(b.title));
    const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId }, { select: { example: true } });
    const setup = (app?.example as { needs?: ExampleNeed[] } | null)?.needs;
    return { filename: `${fileName(name)}.yaml`, text: toAppPackage(source, sorted.map((p) => definitionToSource(p)), setup) };
  }

  async exportPipeline(userId: string, pipelineId: string): Promise<BundleExportView> {
    const { pipeline, version } = (await pipelineResources.tryCurrent(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId })) ?? {};
    if (!pipeline || !version) throw new NotFoundException();
    const definition = version.definition as unknown as CompiledDefinition;
    return { filename: `${fileName(pipeline.name)}.yaml`, text: definitionToSource(definition) };
  }

  /** The user's Apps' and pipelines' names, and (M74-T2c1) their Apps' acronyms: a copy's is made free of them. */
  /** M74-T2c3: the user's Apps' acronyms, by id. */
  private async appAcronyms(userId: string): Promise<Map<string, string>> {
    const apps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, acronym: true } });
    return new Map(apps.map((a) => [a.appId, a.acronym]));
  }

  private async takenNames(userId: string): Promise<{ apps: string[]; appAcronyms: string[] }> {
    const apps = await appResources.list(this.prisma.client, { userId }, { select: { name: true, acronym: true } });
    return { apps: apps.map((a) => a.name), appAcronyms: apps.map((a) => a.acronym) };
  }

  /**
   * The file's documents; as a copy, under names not taken yet, with what refers to them renamed with them. M74-T2c2:
   * each pipeline's acronym as it is saved (free among the user's, or the one of the pipeline it replaces), and what
   * the file names it by with it.
   */
  private async documentsOf(userId: string, text: string, mode?: BundleMode, acronym?: string) {
    const read = await this.writtenDocumentsOf(userId, text, mode, acronym);
    const saved = await pipelineResources.list(this.prisma.client, { userId }, { select: { acronym: true, appId: true } });
    // M74-T2c3: one of the file's replaces the user's of that acronym in the same App, and keeps it.
    const apps = await this.appAcronyms(userId);
    const kept = new Set(mode === "copy" ? [] : saved.map((p) => `${apps.get(p.appId) ?? ""}/${p.acronym}`));
    const sources = freePipelineAcronyms(read.documents, saved.map((p) => p.acronym), kept);
    const documents = read.documents.map((document, i) =>
      sources[i] === document.source ? document : { ...document, ...splitBundle(sources[i])[0], line: document.line, ...(document.lineOf ? { lineOf: document.lineOf } : {}) },
    );
    return { ...read, documents };
  }

  /** M74-T3: a copy's App under `acronym` when the user chose one, else under one proposed free. */
  private async writtenDocumentsOf(userId: string, text: string, mode?: BundleMode, acronym?: string) {
    const copied = (documents: BundleDocument[], taken: { apps: string[]; appAcronyms: string[] }) =>
      freeNames(documents, taken, acronym).map((source, i) => ({ ...documents[i], ...splitBundle(source)[0], line: documents[i].line }));
    if (!isAppPackage(text)) {
      const documents = splitBundle(text);
      if (mode !== "copy" || documents.some((d) => d.kind === "unknown")) return { documents, errors: [], setup: null };
      return { documents: copied(documents, await this.takenNames(userId)), errors: [], setup: null };
    }
    const written = readAppPackage(text);
    const setup = written.setup ? { name: written.name, needs: written.setup } : null;
    if (mode !== "copy" || written.errors.length > 0) return { documents: written.documents, errors: written.errors, setup };
    // A copy's App under a free title ("Lockbox 2"); its acronym is made free by `freeNames` ("lockbox_2", M74-T2c1), and
    // its pipelines are in it by that one.
    const taken = await this.takenNames(userId);
    const copy = readAppPackage(text, freeName(written.name, taken.apps, (n) => `${written.name} ${n}`), written.acronym);
    return { documents: copied(copy.documents, taken), errors: [], setup };
  }

  private async read(userId: string, text: string, mode?: BundleMode, chosen?: string) {
    const { documents, errors: fileErrors, setup } = await this.documentsOf(userId, text, mode, chosen);
    const errors: AppIssue[] = [...fileErrors];
    const items: BundleItemView[] = [];
    const at = (document: BundleDocument, issue: AppIssue): AppIssue => {
      if (document.lineOf) return { ...issue, line: document.lineOf(issue.path) ?? document.line };
      return { ...issue, ...(issue.line !== undefined ? { line: document.line + issue.line - 1 } : { line: document.line }) };
    };

    if (documents.length === 0 && errors.length === 0) errors.push({ path: "", message: "The file has no App or pipeline in it" });
    for (const unknown of documents.filter((d) => d.kind === "unknown")) {
      errors.push({
        path: "",
        message: "This document is neither an App (it has types) nor a pipeline (it has steps)",
        line: unknown.line,
      });
    }
    const appDocuments = documents.filter((d) => d.kind === "app");
    if (appDocuments.length > 1)
      errors.push({ path: "", message: "One App a file: its pipelines may come with it", line: appDocuments[1].line });

    // The App: checked as Save would, and what it changes against the one there is by its acronym (M74-T2c1).
    const appDocument = appDocuments[0];
    let app: AppDefinition | null = null;
    if (appDocument) {
      const checked = checkAppSource(appDocument.source);
      app = checked.definition;
      const name = app?.title ?? appDocument.name ?? "App";
      const found = app ? await this.apps.byAcronym(userId, appAcronym(app)) : null;
      // M74-T3: a copy is a new App: an acronym chosen for it that one of the user's has is refused, never an update.
      const taken = mode === "copy" && found !== null;
      const existing = taken ? null : found;
      // M74-T2c1: a file that leaves its acronym out keeps the App's (as a save does): no change of it.
      const changes = existing && app ? diffApps(existing.definition, { ...app, acronym: app.acronym ?? existing.definition.acronym }) : [];
      // M72-T7e: what the saved data doesn't allow: a copy of its own, or the App as it is.
      const data = existing && app ? await this.apps.dataIssuesOf(userId, existing.appId, existing.definition, app) : [];
      items.push({
        kind: "app",
        name,
        id: existing?.appId ?? null,
        action: !existing ? "create" : changes.length > 0 ? "update" : "same",
        acronym: app ? appAcronym(app) : null,
        changes,
        errors: [
          ...checked.errors.map((e) => at(appDocument, e)),
          ...data,
          ...(taken ? [{ path: "acronym", message: `"${appAcronym(app!)}" is taken: an App of yours has it. Choose another.` }] : []),
        ],
      });
    }

    // Each pipeline: against the App in the file when it names it, else as Save would (the App there is, if any).
    const pipelineDocuments = documents.filter((d) => d.kind === "pipeline");
    const userPipelines = await pipelineResources.list(this.prisma.client, { userId });
    // M74-T2c1: its pipelines name it by its acronym.
    const fileApp = app ? appAcronym(app) : appDocument?.name ? acronymFromTitle(appDocument.name) : null;
    const compiled: { title: string; acronym: string; inApp: boolean; definition: CompiledDefinition }[] = [];
    for (const document of pipelineDocuments) {
      const named = (parseYaml(document.source) as { app?: unknown }).app;
      const result =
        app && named === fileApp
          ? await this.apps.compileWith(document.source, app)
          : await this.apps.compileSource(userId, document.source);
      const name = result.ok ? result.definition.title : (document.name ?? "pipeline");
      // M74-T2c3: a pipeline is the one of its acronym (as `freePipelineAcronyms` wrote it, else as its title proposes).
      const acronym = (result.ok ? result.definition.acronym : undefined) ?? acronymFromTitle(name) ?? name;
      const issues = result.ok ? [] : result.errors.map((e) => ({ path: e.path, message: e.message, line: document.line }));
      if (appDocument && !app && named === fileApp)
        issues.push({ path: "app", message: "Its App in this file has problems", line: document.line });
      // M77-T3c1: every pipeline is in an App: this file's, or one of the user's.
      if (result.ok && !result.definition.app) issues.push({ ...NO_APP, line: document.line });
      // The one it replaces: of that acronym, which `freePipelineAcronyms` kept only for the same App's (or one of no
      // App's): one in another App is never replaced, the file's has a free acronym instead. No two of a file share one.
      const existing = userPipelines.find((p) => p.acronym === acronym);
      const current = existing?.currentVersionId
        ? await pipelineResources.versions.tryGet(this.prisma.client, { userId }, existing.currentVersionId)
        : null;
      // M74-T2c1: a text that leaves its acronym out keeps the pipeline's: no change of it.
      const diff =
        current && result.ok
          ? diffDefinitions(current.definition as unknown as CompiledDefinition, { ...result.definition, acronym: result.definition.acronym ?? existing!.acronym })
          : null;
      const changes = diff && diff.changes.length > 0 ? diff.summary.split("\n") : [];
      items.push({
        kind: "pipeline",
        name,
        id: current ? existing!.pipelineId : null,
        action: !current ? "create" : changes.length > 0 ? "update" : "same",
        acronym: result.ok ? acronym : null,
        changes,
        errors: issues,
      });
      if (result.ok) compiled.push({ title: name, acronym, inApp: app !== null && named === fileApp, definition: result.definition });
    }

    // The user's pipelines of the App that the file leaves out: they must still compile against it.
    const replaced = items.flatMap((i) => (i.kind === "pipeline" && i.id ? [i.id] : []));
    const broken = app ? await this.apps.brokenBy(userId, appAcronym(app), app, replaced) : [];
    const ok = errors.length === 0 && items.every((i) => i.errors.length === 0) && broken.length === 0;
    // M74-T3: what it names outside itself, shown before Import as its save binds it.
    const appId = items.find((i) => i.kind === "app")?.id ?? null;
    const outside = await this.apps.outsideOf(userId, { appId, app, pipelines: compiled });
    return {
      view: { ok, errors, items, broken, outside } satisfies BundleCheckView,
      setup,
      app: appDocument && app ? { source: appDocument.source } : null,
      pipelines: pipelineDocuments.map((d, i) => ({
        key: d.key,
        source: d.source,
        name: items.filter((x) => x.kind === "pipeline")[i].name,
        inApp: app !== null && (parseYaml(d.source) as { app?: unknown }).app === fileApp,
      })),
    };
  }
}

/** A name as a file's: lower case, spaces as dashes, nothing a file system minds. */
function fileName(name: string): string {
  return (
    name
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
      .replaceAll(/^-+|-+$/g, "") || "export"
  );
}
