import { apps as appResources, pipelines as pipelineResources, Prisma, type App, type AppVersion, type PipelineVersion } from "@realentity/storm-db";
import {
  checkAppSource,
  setAppProperty,
  namedPipelines,
  readAppSource,
  type AppDefinition,
  withCurrentNames,
  withCurrentRuns,
  type AppRefs,
  type CompiledDefinition,
  type CurrentNames,
  type DraftPipeline,
  type RestoreListQuery,
  type RestoreListView,
  type RestorePointView,
  type RestorePreviewView,
  type RestoreRequest,
} from "@realentity/storm-shared";
import { diffApps, diffDefinitions } from "@realentity/storm-steps";
import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { holdingApp } from "../apps/app-lock";
import { appOf } from "../apps/app-pipelines";
import { AppsService } from "../apps/apps.service";
import { type SavePointPipeline } from "../apps/save-points";
import { PrismaService } from "../database/prisma.service";
import { BuilderService } from "./builder.service";

/** What is restored: the App's version, and the pipelines that belong with it (null: not known, the App only). */
interface Point {
  savePointId: string | null;
  appVersion: AppVersion;
  pipelines: SavePointPipeline[] | null;
  dateCreated: Date;
}

/** It against what is saved now: what is said, and what the draft has in it. */
interface Planned {
  view: RestorePreviewView;
  app: App;
  source: string;
  pipelines: DraftPipeline[];
}

/**
 * M72-T7: Restore. It opens a draft with an earlier version of the App and its pipelines as they were with it, changed
 * from the versions saved now; Save all saves it, with all its checks and questions. Nothing else changes: not the
 * data (what was deleted stays deleted), names, or whether a pipeline is on.
 */
@Injectable()
export class AppRestoreService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly apps: AppsService,
    private readonly builder: BuilderService,
  ) {}

  /** What it can be restored to, the latest first: the save points, then the versions from before the first of them. */
  async list(userId: string, appId: string, { offset, limit }: RestoreListQuery): Promise<RestoreListView> {
    await this.find(userId, appId);
    const older = { appId, savePoints: { none: {} } };
    const [saved, unrecorded] = await Promise.all([
      this.prisma.client.appSavePoint.count({ where: { appId } }),
      appResources.versions.count(this.prisma.client, { userId }, older),
    ]);
    // One more, so the last one shown is compared with the one before it.
    const rows = await this.prisma.client.appSavePoint.findMany({
      where: { appId },
      orderBy: { number: "desc" },
      skip: offset,
      take: limit + 1,
      include: { appVersion: { select: { version: true, changeSummary: true } } },
    });
    const ids = rows.flatMap((r) => pipelinesOf(r.pipelines).map((p) => p.pipelineVersionId));
    const versions = await pipelineResources.versions.list(this.prisma.client, { userId }, {
      where: { pipelineVersionId: { in: [...new Set(ids)] } },
      select: { pipelineVersionId: true, version: true },
    });
    const numbers = new Map(versions.map((v) => [v.pipelineVersionId, v.version]));
    const points = rows.slice(0, limit).map((row, i): RestorePointView => {
      const before = rows.at(i + 1);
      const { version, changeSummary } = row.appVersion;
      const app = before?.appVersionId === row.appVersionId ? [] : [`App v${version}`, ...(before && changeSummary ? changeSummary.split("\n") : [])];
      return {
        savePointId: row.appSavePointId,
        version,
        dateCreated: row.dateCreated.toISOString(),
        changes: [...app, ...savedPipelines(before ? pipelinesOf(before.pipelines) : [], pipelinesOf(row.pipelines), numbers)],
      };
    });
    const left = limit - points.length;
    const earlier =
      left > 0
        ? await appResources.versions.list(this.prisma.client, { userId }, { where: older, orderBy: { version: "desc" }, skip: Math.max(0, offset - saved), take: left })
        : [];
    return {
      points: [
        ...points,
        ...earlier.map((v) => ({
          savePointId: null,
          version: v.version,
          dateCreated: v.dateCreated.toISOString(),
          changes: [`App v${v.version}`, ...(v.changeSummary?.split("\n") ?? [])],
        })),
      ],
      total: saved + unrecorded,
    };
  }

  /** What restoring it would change. Reads only. */
  async preview(userId: string, appId: string, request: RestoreRequest): Promise<RestorePreviewView> {
    return (await this.plan(userId, appId, request)).view;
  }

  /**
   * Opens it as the App's draft. Never while the App is saved, so the draft is made from versions that belong
   * together; nor while the builder answers the user: what it changes is from the draft as it was when it began, and
   * would replace this one.
   */
  async restore(userId: string, appId: string, request: RestoreRequest): Promise<{ draftId: string }> {
    try {
      return await this.builder.whileIdle(userId, () =>
        holdingApp(this.prisma, userId, appId, async () => {
          const { view, app, source, pipelines } = await this.plan(userId, appId, request);
          if (view.openDraftId) throw new ConflictException(openDraft(app.name));
          if (view.app.length === 0 && pipelines.length === 0) {
            throw new UnprocessableEntityException("Nothing to restore: what can be restored is as it is now");
          }
          const { appDraftId } = await this.prisma.client.appDraft.create({
            data: {
              userId,
              appId,
              name: app.name,
              baseVersionId: app.currentVersionId,
              versions: { create: { version: 1, source, pipelines: pipelines as unknown as Prisma.InputJsonValue, summary: summaryOf(view) } },
            },
          });
          return { draftId: appDraftId };
        }),
      );
    } catch (error) {
      // A chat or another Restore opened one at the same time: an App has one open draft.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new ConflictException(openDraft("The App"));
      throw error;
    }
  }

  private async plan(userId: string, appId: string, request: RestoreRequest): Promise<Planned> {
    const app = await this.find(userId, appId);
    const point = await this.pointOf(userId, appId, request);
    const current = await appResources.versions.get(this.prisma.client, { userId }, app.currentVersionId!);
    const names = await this.apps.currentNames(userId);
    const apps = await appResources.list(this.prisma.client, { userId }, { select: { appId: true, name: true } });
    const saved = await pipelineResources.list(this.prisma.client, { userId }, { where: { currentVersionId: { not: null } }, orderBy: { name: "asc" } });
    const then = point.pipelines ?? [];
    const versions = await pipelineResources.versions.list(this.prisma.client, { userId }, {
      where: { pipelineVersionId: { in: [...saved.map((p) => p.currentVersionId!), ...then.map((p) => p.pipelineVersionId)] } },
    });
    const definitions = new Map(versions.map((v) => [v.pipelineVersionId, definitionOf(v)]));
    const appNow = (versionId: string | null) => appOf(definitions.get(versionId ?? ""), apps);

    // A name then is that pipeline's, whatever it is called now, even where the version didn't hold it by id yet.
    const idsThen = Object.fromEntries(then.map((p) => [p.name, p.pipelineId]));
    const source = appSource(point.appVersion, app.name, idsThen, names);
    const now = appSource(current, app.name, {}, names);

    const pipelines: DraftPipeline[] = [];
    const view: RestorePreviewView = {
      savePointId: point.savePointId,
      version: point.appVersion.version,
      dateCreated: point.dateCreated.toISOString(),
      app: diffApps(readAppSource(now), keptAcronym(readAppSource(source), readAppSource(now))),
      data: await this.apps.dataIssuesOf(appId, readAppSource(now), readAppSource(source)),
      pipelines: [],
      deleted: [],
      moved: [],
      others: [],
      newer: point.pipelines
        ? saved.filter((p) => appNow(p.currentVersionId)?.appId === appId && !then.some((t) => t.pipelineId === p.pipelineId)).map((p) => p.name)
        : [],
      openDraftId: (await this.prisma.client.appDraft.findFirst({ where: { appId, userId, status: "open" } }))?.appDraftId ?? null,
    };
    if (view.app.length > 0) {
      const { pages } = readAppSource(point.appVersion.source);
      const runs = pages.flatMap((page) => ("actions" in page ? page.actions.map((action) => action.run) : []));
      const ids = { ...idsThen, ...(point.appVersion.refs as AppRefs | null)?.pipelines };
      view.others.push(...othersNow(runs, ids, names).map((run) => otherNow("A button of the App", run)));
    }
    for (const { pipelineId, pipelineVersionId, name } of then) {
      const pipeline = saved.find((p) => p.pipelineId === pipelineId);
      const was = definitions.get(pipelineVersionId);
      const is = definitions.get(pipeline?.currentVersionId ?? "");
      if (!pipeline || !was || !is) {
        view.deleted.push(name);
        continue;
      }
      const owner = appNow(pipeline.currentVersionId);
      if (owner?.appId !== appId) {
        view.moved.push({ name: pipeline.name, app: owner?.name ?? null });
        continue;
      }
      const definition = named(was, pipeline.name, app.acronym, idsThen, names);
      const { changes, summary } = diffDefinitions(named(is, pipeline.name, app.acronym, {}, names), definition);
      if (changes.length === 0) continue;
      const ids = { ...idsThen, ...was.refs?.pipelines };
      view.others.push(...othersNow(namedPipelines(was), ids, names).map((other) => otherNow(`"${pipeline.name}"`, other)));
      view.pipelines.push({ name: pipeline.name, changes: summary.split("\n").filter(Boolean) });
      // Changed from the version saved now: Save all says what is saved meanwhile.
      pipelines.push({ definition, baseVersionId: pipeline.currentVersionId, pipelineId: pipeline.pipelineId });
    }
    return { view, app, source: view.app.length > 0 ? source : now, pipelines };
  }

  private async pointOf(userId: string, appId: string, request: RestoreRequest): Promise<Point> {
    if ("savePointId" in request) {
      const row = await this.prisma.client.appSavePoint.findFirst({ where: { appSavePointId: request.savePointId, appId }, include: { appVersion: true } });
      if (!row) throw new NotFoundException();
      return { savePointId: row.appSavePointId, appVersion: row.appVersion, pipelines: pipelinesOf(row.pipelines), dateCreated: row.dateCreated };
    }
    const appVersion = await appResources.versions.first(this.prisma.client, { userId }, { where: { appId, version: request.version, savePoints: { none: {} } } });
    if (!appVersion) throw new NotFoundException();
    return { savePointId: null, appVersion, pipelines: null, dateCreated: appVersion.dateCreated };
  }

  private async find(userId: string, appId: string): Promise<App> {
    const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId });
    if (!app?.currentVersionId) throw new NotFoundException();
    return app;
  }
}

function openDraft(name: string): string {
  return `${name === "The App" ? name : `"${name}"`} has an open draft: save or discard it first`;
}

function pipelinesOf(stored: Prisma.JsonValue): SavePointPipeline[] {
  return stored as unknown as SavePointPipeline[];
}

function definitionOf(version: PipelineVersion): CompiledDefinition {
  return version.definition as unknown as CompiledDefinition;
}

/** What a save point has that the one before it hasn't: each version saved then, and the pipelines that left. */
function savedPipelines(before: SavePointPipeline[], after: SavePointPipeline[], numbers: ReadonlyMap<string, number>): string[] {
  const saved = after.filter((p) => !before.some((b) => b.pipelineVersionId === p.pipelineVersionId));
  const left = before.filter((b) => !after.some((p) => p.pipelineId === b.pipelineId));
  return [
    ...saved.map((p) => `${p.name} ${numbers.has(p.pipelineVersionId) ? `v${numbers.get(p.pipelineVersionId)}` : "(deleted since)"}`),
    ...left.map((p) => `${p.name} no longer in it`),
  ];
}

/** A version's YAML under the App's title now (M74-T2c1: `title:`), its buttons' pipelines under their names now. */
function appSource(version: AppVersion, name: string, ids: Record<string, string>, names: CurrentNames): string {
  const { definition } = checkAppSource(version.source);
  if (!definition) throw new ConflictException(`Version ${version.version} of the App can't be restored: this version of Storm no longer reads it`);
  const refs = { pipelines: { ...ids, ...(version.refs as AppRefs | null)?.pipelines } };
  const source = withCurrentRuns(version.source, refs, names);
  return definition.title === name ? source : setAppProperty(source, "title", name);
}

/**
 * A pipeline's version under its name now, in its App (by its acronym, M74-T2c1), with the pipelines it names under
 * theirs.
 */
function named(definition: CompiledDefinition, name: string, app: string, ids: Record<string, string>, names: CurrentNames): CompiledDefinition {
  const refs = { ...definition.refs, pipelines: { ...ids, ...definition.refs?.pipelines } };
  return { ...withCurrentNames({ ...definition, refs }, names, name), app };
}

/** Of the names of pipelines written in a version, those of one that was deleted which another pipeline has now. */
function othersNow(written: string[], ids: Record<string, string>, names: CurrentNames): string[] {
  const taken = new Set(Object.values(names.pipelines));
  return [...new Set(written)].filter((name) => Object.hasOwn(ids, name) && !Object.hasOwn(names.pipelines, ids[name]) && taken.has(name));
}

function otherNow(who: string, name: string): string {
  return `${who} refers to "${name}", which was deleted: another pipeline has that name now, and would be used instead`;
}

/** Said with the draft until it is saved. */
function summaryOf({ version, savePointId, deleted, moved, others }: RestorePreviewView): string {
  const left = [
    ...(deleted.length > 0 ? [`Deleted, so not restored: ${deleted.join(", ")}.`] : []),
    ...(moved.length > 0 ? [`No longer in this App, so not restored: ${moved.map((m) => m.name).join(", ")}.`] : []),
    ...others.map((line) => `${line}.`),
  ];
  return [
    savePointId ? `Restored from a save with version ${version} of the App.` : `Restored from version ${version} of the App, without its pipelines.`,
    ...left,
    "Data deleted since doesn't come back.",
  ].join(" ");
}

/** M74-T2c1: a version from before the App had an acronym keeps the one it has now (`now`): no change for that. */
function keptAcronym(version: AppDefinition, now: AppDefinition): AppDefinition {
  return { ...version, acronym: version.acronym ?? now.acronym };
}
