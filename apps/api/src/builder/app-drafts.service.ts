import { Prisma, type AppDraft, type AppDraftVersion } from "@realentity/storm-db";
import {
  checkAppSource,
  definitionToSource,
  editAppSource,
  readAppSource,
  type AppDraftStatus,
  type AppDraftSummaryView,
  type AppDraftView,
  type CompiledDefinition,
  type DraftPipeline,
  type SaveAppDraftRequest,
} from "@realentity/storm-shared";
import { diffApps, diffDefinitions } from "@realentity/storm-steps";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { appOf } from "../apps/app-pipelines";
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
  pipelines: DraftPipeline[];
  /** The builder's message that made its latest version; null: made by hand. */
  messageId: string | null;
}

/** What a chat proposed for an App: the App as written and its new or changed pipelines, each whole. */
export interface DraftChange {
  appName: string;
  appSource: string;
  pipelines: CompiledDefinition[];
  summary: string | null;
}

type Db = Prisma.TransactionClient | PrismaService["client"];

/**
 * M72-T2: App drafts (docs/design.md §2.1): one open draft per App, a saved App's by its id, a new App's by its name;
 * each change is a version of it, from any chat about the App. Save applies the latest version whole, after saying
 * what changed in the saved App since the draft began. Nothing here is ever deleted: a draft saved or discarded is kept.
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

  /** The open draft of the App of that name: the saved App's, else a new App's. */
  async openByName(userId: string, name: string): Promise<OpenDraft | null> {
    const draft = await this.draftOfName(this.prisma.client, userId, name);
    return draft && this.latest(this.prisma.client, draft);
  }

  /**
   * A change a chat proposed, as the next version of the App's open draft (a new one when it has none); the chat works
   * on that draft from now on. Each pipeline keeps the version it changes: the one it had in the draft, else the saved
   * pipeline's of its name. In the transaction that stores the chat's message.
   */
  async record(tx: Prisma.TransactionClient, userId: string, chatId: string, messageId: string | null, change: DraftChange): Promise<string> {
    const app = await this.savedApp(tx, userId, change.appName);
    let draft = await this.draftOfName(tx, userId, change.appName);
    draft ??= await tx.appDraft.create({
      data: { userId, appId: app?.appId ?? null, name: change.appName, baseVersionId: app?.currentVersionId ?? null },
    });
    const before = await this.latest(tx, draft);
    const pipelines: DraftPipeline[] = [];
    for (const definition of change.pipelines) {
      const kept = before?.pipelines.find((p) => p.definition.name === definition.name);
      const base = kept ? kept.baseVersionId : await this.savedVersionOf(tx, userId, definition.name);
      pipelines.push({ definition, baseVersionId: base });
    }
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
    return {
      ...(await this.summary(draft, latest)),
      source: latest?.source ?? "",
      summary: row?.summary ?? null,
      pipelineSources: (latest?.pipelines ?? []).map((p) => ({ name: p.definition.name, source: definitionToSource(p.definition), isNew: p.baseVersionId === null })),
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
    if (definition.name !== name) throw new BadRequestException(`A draft keeps its App's name ("${name}"): rename the App once it is saved`);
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
   * the draft still open. When the saved App or a pipeline changed since the draft began, it is refused with what
   * changed, until the user saves over it (`overChanges`).
   */
  save(userId: string, draftId: string, request: SaveAppDraftRequest, chatId: string | null): Promise<{ appId: string }> {
    return this.prisma.transaction(() => this.saveWhole(userId, draftId, request, chatId));
  }

  private async saveWhole(userId: string, draftId: string, { overChanges }: SaveAppDraftRequest, chatId: string | null): Promise<{ appId: string }> {
    // Claimed first, only while it is open: a second Save waits here for the first, then finds it saved.
    const claimed = await this.prisma.client.appDraft.updateMany({ where: { appDraftId: draftId, userId, status: "open" }, data: { status: "saved" } });
    const draft = await this.find(userId, draftId);
    if (claimed.count === 0) throw new ConflictException(`This draft was ${draft.status}`);
    const latest = await this.latest(this.prisma.client, draft);
    if (!latest) throw new ConflictException("This draft has nothing in it yet");

    if (!overChanges) {
      const changedSince = await this.changedSince(userId, draft, latest);
      if (changedSince.length > 0) {
        throw new ConflictException({ message: `"${latest.name}" changed since this draft began: saving it replaces those changes`, changedSince });
      }
    }

    // Checked first, together: the App, and every pipeline against it.
    const app = readAppSource(latest.source);
    const sources = latest.pipelines.map((p) => definitionToSource(p.definition));
    const checked = await Promise.all(sources.map((source) => this.apps.compileWith(source, app)));
    const problems = checked.flatMap((r, i) => (r.ok ? [] : r.errors.map((e) => ({ path: `${latest.pipelines[i].definition.name}: ${e.path}`, message: e.message }))));
    if (problems.length > 0) throw new BadRequestException({ message: "The draft no longer compiles", errors: problems });

    const existing = await this.apps.byName(userId, app.name);
    const names = latest.pipelines.map((p) => p.definition.name);
    await this.refuseOthers(userId, names, existing?.appId ?? null);

    let appId = existing?.appId ?? null;
    if (!existing) appId = (await this.apps.create(userId, latest.source)).appId;
    // Its other pipelines are checked against it there; the draft's were here, and their next versions follow.
    else if (diffApps(existing.definition, app).length > 0) await this.apps.save(userId, existing.appId, latest.source, names);
    // Saved ones only: a pipeline that was never saved may share a name.
    const saved = await this.prisma.client.pipeline.findMany({ where: { userId, currentVersionId: { not: null } } });
    const byName = new Map(saved.map((p) => [p.name, p]));
    for (const [i, { definition }] of latest.pipelines.entries()) {
      const pipeline = byName.get(definition.name);
      if (!pipeline?.currentVersionId) {
        await this.pipelines.create(userId, sources[i], chatId ?? undefined);
        continue;
      }
      const current = await this.prisma.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.currentVersionId } });
      // A pipeline of this App follows a rename by its id: that alone is no new version.
      const now = current.definition as unknown as CompiledDefinition;
      const before = now.refs?.appId && now.refs.appId === appId ? { ...now, app: app.name } : now;
      if (diffDefinitions(before, definition).changes.length > 0) {
        await this.pipelines.addVersion(userId, pipeline.pipelineId, sources[i], chatId ?? undefined);
      }
    }
    await this.prisma.client.appDraft.update({ where: { appDraftId: draftId }, data: { appId } });
    return { appId: appId! };
  }

  /** A saved pipeline of another App is another pipeline, though its name is the same: never replaced by this App's. */
  private async refuseOthers(userId: string, names: string[], appId: string | null): Promise<void> {
    const pipelines = await this.prisma.client.pipeline.findMany({ where: { userId, name: { in: names }, currentVersionId: { not: null } } });
    const versions = await this.prisma.client.pipelineVersion.findMany({ where: { pipelineVersionId: { in: pipelines.map((p) => p.currentVersionId!) } } });
    const apps = await this.prisma.client.app.findMany({ where: { userId }, select: { appId: true, name: true } });
    for (const pipeline of pipelines) {
      const version = versions.find((v) => v.pipelineVersionId === pipeline.currentVersionId);
      const owner = appOf(version?.definition as unknown as CompiledDefinition | undefined, apps);
      if (owner && owner.appId !== appId) {
        throw new ConflictException(`"${pipeline.name}" is another pipeline, in "${owner.name}": give this App's another name. Nothing was saved`);
      }
    }
  }

  /** What changed in the saved App and its pipelines since the draft began, as lines. Not its name: the draft follows it. */
  private async changedSince(userId: string, draft: AppDraft, latest: OpenDraft): Promise<string[]> {
    const lines: string[] = [];
    const appVersion = (id: string | null) => (id ? this.prisma.client.appVersion.findUnique({ where: { appVersionId: id } }) : Promise.resolve(null));
    const pipelineVersion = (id: string | null) =>
      id ? this.prisma.client.pipelineVersion.findUnique({ where: { pipelineVersionId: id } }) : Promise.resolve(null);
    const app = draft.appId ? await this.prisma.client.app.findFirst({ where: { appId: draft.appId, userId } }) : null;
    if (app && app.currentVersionId !== draft.baseVersionId) {
      const [base, current] = await Promise.all([appVersion(draft.baseVersionId), appVersion(app.currentVersionId)]);
      const [was, is] = [base && readAppSource(base.source), current && readAppSource(current.source)];
      const changes = was && is ? diffApps({ ...was, name: is.name }, is) : [];
      const onlyRenamed = was && is && was.name !== is.name && changes.length === 0;
      if (!onlyRenamed) lines.push(...(changes.length > 0 ? changes.map((c) => `the App: ${c}`) : ["the App was saved again"]));
    }
    // A new App's name taken since, by another App.
    if (!draft.appId && (await this.apps.byName(userId, latest.name))) lines.push(`an App named "${latest.name}" was saved meanwhile`);
    for (const { definition, baseVersionId } of latest.pipelines) {
      const now = await this.savedVersionOf(this.prisma.client, userId, definition.name);
      if (now === baseVersionId) continue;
      if (!baseVersionId) {
        lines.push(`"${definition.name}" was saved meanwhile, as a pipeline of its own`);
        continue;
      }
      const [base, current] = await Promise.all([pipelineVersion(baseVersionId), pipelineVersion(now)]);
      if (!current) {
        lines.push(`"${definition.name}" was deleted`);
        continue;
      }
      const summary = base ? diffDefinitions(base.definition as unknown as CompiledDefinition, current.definition as unknown as CompiledDefinition).summary : "";
      lines.push(...(summary ? summary.split("\n").filter(Boolean).map((l) => `"${definition.name}": ${l}`) : [`"${definition.name}" was saved again`]));
    }
    return lines;
  }

  /** The user's saved App of that name; null: none. */
  private async savedApp(db: Db, userId: string, name: string) {
    const app = await db.app.findUnique({ where: { userId_name: { userId, name } } });
    return app?.currentVersionId ? app : null;
  }

  /** The open draft of the App of that name: the saved App's by its id, else a new App's by the name. */
  private async draftOfName(db: Db, userId: string, name: string): Promise<AppDraft | null> {
    const app = await this.savedApp(db, userId, name);
    return app
      ? db.appDraft.findFirst({ where: { appId: app.appId, status: "open" } })
      : db.appDraft.findFirst({ where: { userId, appId: null, name, status: "open" } });
  }

  /** The current version of the user's saved pipeline of that name; null: none. */
  private async savedVersionOf(db: Db, userId: string, name: string): Promise<string | null> {
    const pipeline = await db.pipeline.findFirst({ where: { userId, name, currentVersionId: { not: null } } });
    return pipeline?.currentVersionId ?? null;
  }

  /** Whether one of the draft's versions was made by this message: then it is this draft's, whatever the App is called now. */
  async madeBy(draftId: string, messageId: string): Promise<boolean> {
    return (await this.prisma.client.appDraftVersion.count({ where: { appDraftId: draftId, builderMessageId: messageId } })) > 0;
  }

  /**
   * The draft at its latest version. A saved App's has the App's name as it is now, in its YAML and its pipelines too
   * (a rename is followed, as pipelines follow it, M39); what is stored stays as it was written.
   */
  private async latest(db: Db, draft: AppDraft): Promise<OpenDraft | null> {
    const stored: AppDraftVersion | null = await db.appDraftVersion.findFirst({ where: { appDraftId: draft.appDraftId }, orderBy: { version: "desc" } });
    if (!stored) return null;
    const app = draft.appId ? await db.app.findUnique({ where: { appId: draft.appId }, select: { name: true } }) : null;
    const version = app ? underName(stored, app.name) : stored;
    return {
      draftId: draft.appDraftId,
      name: app?.name ?? draft.name,
      appId: draft.appId,
      baseVersionId: draft.baseVersionId,
      version: version.version,
      source: version.source,
      pipelines: version.pipelines as unknown as DraftPipeline[],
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
      pipelines: (latest?.pipelines ?? []).map((p) => p.definition.name),
      chatIds: chats.map((c) => c.builderChatId),
      dateUpdated: draft.dateUpdated.toISOString(),
    };
  }
}

/** A draft's version with its App, and the App its pipelines name, under this name; as it is when that is its name. */
function underName(version: AppDraftVersion, name: string): AppDraftVersion {
  const written = readAppSource(version.source).name;
  if (written === name) return version;
  const pipelines = (version.pipelines as unknown as DraftPipeline[]).map((p) => (p.definition.app === written ? { ...p, definition: { ...p.definition, app: name } } : p));
  return {
    ...version,
    source: editAppSource(version.source, (document) => document.setIn(["name"], name)),
    pipelines: pipelines as unknown as Prisma.JsonValue,
  };
}
