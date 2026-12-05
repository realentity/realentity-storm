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
  acronymFromTitle,
  appAcronym,
} from "@realentity/storm-shared";
import { apps as appResources, pipelines as pipelineResources } from "@realentity/storm-db";
import { diffApps, diffDefinitions } from "@realentity/storm-steps";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { parse as parseYaml } from "yaml";
import { appOf } from "../apps/app-pipelines";
import { AppsService } from "../apps/apps.service";
import { PrismaService } from "../database/prisma.service";
import { SAVE_MS } from "../apps/app-lock";
import { PipelinesService } from "../pipelines/pipelines.service";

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
  ) {}

  async check(userId: string, text: string, mode?: BundleMode): Promise<BundleCheckView> {
    return (await this.read(userId, text, mode)).view;
  }

  async save(userId: string, { text, mode, example }: BundleRequest): Promise<BundleCheckView> {
    const { view, app, pipelines, setup } = await this.read(userId, text, mode);
    if (!view.ok) throw new BadRequestException({ message: "The file has problems: nothing was saved", ...view });
    if (!mode && view.items.some((i) => i.id !== null)) {
      throw new ConflictException({ message: "Some of this file is here already: choose to update it or to install a copy", ...view });
    }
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
          await this.apps.save(userId, item.id!, app.source, { savedWith: pipelines.map((p) => p.name), keep: true });
        }
      }
      // M72-T10: those of the file's App go to it by its id.
      const appId = view.items.find((i) => i.kind === "app")?.id;
      for (const pipeline of pipelines) {
        const item = view.items.find((i) => i.kind === "pipeline" && i.name === pipeline.name)!;
        // A save of several asks nothing: what it would ask is kept as held, and said in the version (decided 2026-12-04).
        const options = { ...(pipeline.inApp && appId ? { app: appId } : {}), keep: true };
        if (item.action === "create") item.id = (await this.pipelines.create(userId, pipeline.source, options)).pipelineId;
        else if (item.action === "update") await this.pipelines.addVersion(userId, item.id!, pipeline.source, options);
      }
      // What the file's App and pipelines name of each other, bound among themselves (M72-T10): the App is saved ahead of
      // its pipelines, and a trigger may name one further down.
      const saved = view.items.flatMap((i) => (i.kind === "pipeline" && i.id ? [i.id] : []));
      await this.apps.bindWithin(userId, appId ?? null, saved);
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
  private async takenNames(userId: string): Promise<{ apps: string[]; pipelines: string[]; appAcronyms: string[] }> {
    const [apps, pipelines] = await Promise.all([
      appResources.list(this.prisma.client, { userId }, { select: { name: true, acronym: true } }),
      pipelineResources.list(this.prisma.client, { userId }, { select: { name: true } }),
    ]);
    return { apps: apps.map((a) => a.name), pipelines: pipelines.map((p) => p.name), appAcronyms: apps.map((a) => a.acronym) };
  }

  /**
   * The file's documents; as a copy, under names not taken yet, with what refers to them renamed with them. M74-T2c2:
   * each pipeline's acronym as it is saved (free among the user's, or the one of the pipeline it replaces), and what
   * the file names it by with it.
   */
  private async documentsOf(userId: string, text: string, mode?: BundleMode) {
    const read = await this.writtenDocumentsOf(userId, text, mode);
    const saved = await pipelineResources.list(this.prisma.client, { userId }, { select: { name: true, acronym: true } });
    const kept = mode === "copy" ? {} : Object.fromEntries(saved.map((p) => [p.name, p.acronym]));
    const sources = freePipelineAcronyms(read.documents, saved.map((p) => p.acronym), kept);
    const documents = read.documents.map((document, i) =>
      sources[i] === document.source ? document : { ...document, ...splitBundle(sources[i])[0], line: document.line, ...(document.lineOf ? { lineOf: document.lineOf } : {}) },
    );
    return { ...read, documents };
  }

  private async writtenDocumentsOf(userId: string, text: string, mode?: BundleMode) {
    const copied = (documents: BundleDocument[], taken: { apps: string[]; pipelines: string[]; appAcronyms: string[] }) =>
      freeNames(documents, taken).map((source, i) => ({ ...documents[i], ...splitBundle(source)[0], line: documents[i].line }));
    if (!isAppPackage(text)) {
      const documents = splitBundle(text);
      if (mode !== "copy" || documents.some((d) => d.kind === "unknown")) return { documents, errors: [], setup: null };
      return { documents: copied(documents, await this.takenNames(userId)), errors: [], setup: null };
    }
    const written = readAppPackage(text);
    const setup = written.setup ? { name: written.name, needs: written.setup } : null;
    if (mode !== "copy" || written.errors.length > 0) return { documents: written.documents, errors: written.errors, setup };
    // A copy's pipelines are named after its App: "Lockbox 2 · Sync"; its acronym is made free by `freeNames`
    // ("lockbox_2", M74-T2c1), and its pipelines are in it by that one.
    const taken = await this.takenNames(userId);
    const copy = readAppPackage(text, freeName(written.name, taken.apps, (n) => `${written.name} ${n}`), written.acronym);
    return { documents: copied(copy.documents, taken), errors: [], setup };
  }

  private async read(userId: string, text: string, mode?: BundleMode) {
    const { documents, errors: fileErrors, setup } = await this.documentsOf(userId, text, mode);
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
      const existing = app ? await this.apps.byAcronym(userId, appAcronym(app)) : null;
      // M74-T2c1: a file that leaves its acronym out keeps the App's (as a save does): no change of it.
      const changes = existing && app ? diffApps(existing.definition, { ...app, acronym: app.acronym ?? existing.definition.acronym }) : [];
      // M72-T7e: what the saved data doesn't allow: a copy of its own, or the App as it is.
      const data = existing && app ? await this.apps.dataIssuesOf(existing.appId, existing.definition, app) : [];
      items.push({
        kind: "app",
        name,
        id: existing?.appId ?? null,
        action: !existing ? "create" : changes.length > 0 ? "update" : "same",
        changes,
        errors: [...checked.errors.map((e) => at(appDocument, e)), ...data],
      });
    }

    // Each pipeline: against the App in the file when it names it, else as Save would (the App there is, if any).
    const pipelineDocuments = documents.filter((d) => d.kind === "pipeline");
    const byName = new Map((await pipelineResources.list(this.prisma.client, { userId })).map((p) => [p.name, p]));
    const userApps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, name: true, acronym: true } });
    // M74-T2c1: its pipelines name it by its acronym.
    const fileApp = app ? appAcronym(app) : appDocument?.name ? acronymFromTitle(appDocument.name) : null;
    const seen = new Set<string>();
    for (const document of pipelineDocuments) {
      const named = (parseYaml(document.source) as { app?: unknown }).app;
      const result =
        app && named === fileApp
          ? await this.apps.compileWith(document.source, app)
          : await this.apps.compileSource(userId, document.source);
      const name = result.ok ? result.definition.title : (document.name ?? "pipeline");
      const issues = result.ok ? [] : result.errors.map((e) => ({ path: e.path, message: e.message, line: document.line }));
      if (appDocument && !app && named === fileApp)
        issues.push({ path: "app", message: "Its App in this file has problems", line: document.line });
      if (seen.has(name)) issues.push({ path: "name", message: `"${name}" is in the file twice`, line: document.line });
      seen.add(name);
      const existing = byName.get(name);
      const current = existing?.currentVersionId
        ? await pipelineResources.versions.tryGet(this.prisma.client, { userId }, existing.currentVersionId)
        : null;
      // The same name in another App is another pipeline: never replaced by this one.
      const owner = current ? appOf(current.definition as unknown as CompiledDefinition, userApps) : null;
      if (current && (owner?.acronym ?? null) !== (typeof named === "string" ? named.trim() : null)) {
        const where = owner ? `in "${owner.name}"` : "outside any App";
        issues.push({ path: "name", message: `"${name}" is another pipeline, ${where}: install a copy, or rename this one in the file`, line: document.line });
      }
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
        changes,
        errors: issues,
      });
    }

    // The user's pipelines of the App that the file leaves out: they must still compile against it.
    const broken = app ? await this.apps.brokenBy(userId, appAcronym(app), app, [...seen]) : [];
    const ok = errors.length === 0 && items.every((i) => i.errors.length === 0) && broken.length === 0;
    return {
      view: { ok, errors, items, broken } satisfies BundleCheckView,
      setup,
      app: appDocument && app ? { source: appDocument.source } : null,
      pipelines: pipelineDocuments.map((d, i) => ({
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
