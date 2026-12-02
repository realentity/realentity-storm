import { unfinishedRuns, type DataEntity, type Prisma } from "@realentity/storm-db";
import {
  canonicalJson,
  checkAppSource,
  readAppSource,
  removeField,
  removeStages,
  removeType,
  type AppIssue,
  type DataAction,
  type DataActionCounts,
  type DataActionPreview,
  type DataType,
  type RunDataActionRequest,
} from "@realentity/storm-shared";
import { actionTarget, actOn } from "@realentity/storm-steps";
import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { AppFilesService } from "./app-files.service";
import { savingApp } from "./app-lock";
import { AppsService } from "./apps.service";

/** Entities read and written at a time. */
const BATCH = 500;

interface Looked {
  preview: DataActionPreview;
  app: { appId: string; name: string };
  type: DataType;
}

/**
 * M72-T7e: what the user does to a paused App's data, never to the App: a field's values deleted, a type's items, its
 * stage data, or its items moved to another stage. Each is looked at first (nothing changes), then done after a yes,
 * with the App to itself: looked at again, and done only if it would still do what was seen, in one transaction, in
 * batches. Refused while the App runs, while a run of it isn't over, and while something uses what it deletes (as a
 * save that removes it would be refused). A line in the App's history says what, never a value. No pipeline is told.
 */
@Injectable()
export class AppDataActionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly apps: AppsService,
    private readonly files: AppFilesService,
  ) {}

  async preview(userId: string, appId: string, action: DataAction): Promise<DataActionPreview> {
    return (await this.look(userId, appId, action)).preview;
  }

  run(userId: string, appId: string, { action, expect }: RunDataActionRequest): Promise<DataActionPreview> {
    return savingApp(this.prisma, userId, appId, async () => {
      const { preview, type } = await this.look(userId, appId, action);
      if (preview.refusals.length > 0) throw new ConflictException({ message: "It can't be done now", errors: preview.refusals, preview });
      if (canonicalJson(preview.counts) !== canonicalJson(expect)) {
        throw new ConflictException({ message: "What it would change has changed since you looked: look again", errors: [], preview });
      }
      await this.walk(appId, action, type, true);
      await this.prisma.client.appDataAction.create({ data: { appId, kind: action.kind, target: preview.target, counts: preview.counts } });
      return preview;
    });
  }

  private async look(userId: string, appId: string, action: DataAction): Promise<Looked> {
    const row = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    const version = row?.currentVersionId ? await this.prisma.client.appVersion.findUnique({ where: { appVersionId: row.currentVersionId } }) : null;
    if (!row || !version) throw new NotFoundException();
    const definition = readAppSource(version.source);
    const app = { appId, name: row.name };
    const type = Object.hasOwn(definition.types, action.type) ? definition.types[action.type] : undefined;
    if (!type) throw new NotFoundException(`"${row.name}" has no type "${action.type}"`);

    const refusals: AppIssue[] = [];
    const refuse = (message: string, path = "") => refusals.push({ path, message });
    if (!row.pausedAt) refuse(`Pause "${row.name}" first: its data is changed only while it is paused`);
    const runs = await unfinishedRuns(this.prisma.client, userId, app);
    if (runs.length > 0) refuse(`${runs.length === 1 ? "1 run" : `${runs.length} runs`} of it ${runs.length === 1 ? "isn't" : "aren't"} over: let ${runs.length === 1 ? "it" : "them"} finish, or cancel ${runs.length === 1 ? "it" : "them"}`);

    // What a save removing it would leave of the App, to check its uses as that save would.
    let without: string | null = null;
    let named: string | undefined;
    switch (action.kind) {
      case "deleteField":
        if (action.field === type.key) refuse(`${action.field} is ${action.type}'s key: delete its items instead`);
        else if (action.field === type.stages?.field) refuse(`${action.field} is ${action.type}'s stage: delete its stage data instead`);
        else if (Object.hasOwn(type.fields, action.field)) without = removeField(version.source, action.type, action.field);
        named = action.field;
        break;
      case "deleteItems":
        without = removeType(version.source, action.type);
        break;
      case "deleteStages":
        if (!type.stages) refuse(`${action.type} has no stages`);
        else without = removeStages(version.source, action.type);
        break;
      case "moveStage": {
        const states = type.stages?.states ?? [];
        if (!type.stages) refuse(`${action.type} has no stages`);
        else if (!states.includes(action.to)) refuse(`${action.to} isn't one of ${action.type}'s stages`);
        else if (action.from !== null && !states.includes(action.from)) refuse(`${action.from} isn't one of ${action.type}'s stages`);
        else if (action.from === action.to) refuse(`Its items are in ${action.to} already`);
        break;
      }
    }
    let mentions: string[] = [];
    if (without !== null || named) {
      const left = without === null ? definition : checkAppSource(without).definition;
      if (!left) refuse(`Without it, "${row.name}" would have problems: ${checkAppSource(without!).errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
      else {
        const uses = await this.apps.usesOf(userId, app, left, named);
        refusals.push(...uses.issues);
        mentions = uses.mentions;
      }
    }
    const counts = await this.walk(appId, action, type, false);
    if (refusals.length === 0 && counts.items === 0) refuse("There is nothing to change");
    return { preview: { target: actionTarget(action), counts, refusals, mentions }, app, type };
  }

  /** Counts what it changes; with `write`, changes it, and its files go once nothing in their entity names them. */
  private async walk(appId: string, action: DataAction, type: DataType, write: boolean): Promise<DataActionCounts> {
    const where = { appId, type: action.type };
    if (action.kind === "deleteItems") {
      const items = await this.prisma.client.dataEntity.count({ where });
      const files = await this.prisma.client.appFile.count({ where: { ...where, key: { not: null } } });
      if (write) {
        await this.files.removeType(appId, action.type);
        await this.prisma.client.dataEntity.deleteMany({ where });
      }
      return { items, values: 0, files };
    }
    const counts = { items: 0, values: 0, files: 0 };
    const now = new Date();
    for await (const batch of this.batches(appId, action.type)) {
      const held = await this.prisma.client.appFile.findMany({ where: { ...where, key: { in: batch.map((e) => e.key) } }, select: { key: true, appFileId: true } });
      for (const entity of batch) {
        const item = {
          value: (entity.value ?? {}) as Record<string, unknown>,
          mine: (entity.mine ?? {}) as Record<string, unknown>,
          stage: entity.stage,
          stageDates: (entity.stageDates ?? {}) as Record<string, string>,
        };
        const acted = actOn(action, type, item, now);
        if (!acted) continue;
        counts.items++;
        counts.values += acted.values;
        const named = fileIds(acted.next.value, acted.next.mine);
        counts.files += held.filter((f) => f.key === entity.key && !named.has(f.appFileId)).length;
        if (!write) continue;
        const { value, mine, stage, stageDates } = acted.next;
        await this.prisma.client.dataEntity.update({
          where: { dataEntityId: entity.dataEntityId },
          data: { value: value as Prisma.InputJsonObject, mine: mine as Prisma.InputJsonObject, stage, stageDates },
        });
        await this.files.release(appId, action.type, entity.key, value, mine);
      }
    }
    return counts;
  }

  /** A type's entities, those no longer in their source too, by key, a batch at a time. */
  private async *batches(appId: string, type: string): AsyncIterable<DataEntity[]> {
    for (let after: string | undefined; ; ) {
      const batch = await this.prisma.client.dataEntity.findMany({
        where: { appId, type, ...(after === undefined ? {} : { key: { gt: after } }) },
        orderBy: { key: "asc" },
        take: BATCH,
      });
      if (batch.length > 0) yield batch;
      if (batch.length < BATCH) return;
      after = batch[batch.length - 1].key;
    }
  }
}

/** The ids of the files an entity's values name, wherever they are in them. */
function fileIds(...held: unknown[]): Set<string> {
  const ids = new Set<string>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") {
      const id = (value as { id?: unknown }).id;
      if (typeof id === "string") ids.add(id);
      Object.values(value).forEach(collect);
    }
  };
  held.forEach(collect);
  return ids;
}
