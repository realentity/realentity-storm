import { SealKeys, sealField } from "@realentity/storm-crypto";
import { appFiles, apps as appResources, appTypes, dataItems, unfinishedRuns, type AppFileRow, type AppPartIds } from "@realentity/storm-db";
import { type FileKind, type StoredFile } from "@realentity/storm-files";
import {
  canonicalJson,
  checkAppSource,
  readAppSource,
  removeField,
  removeStages,
  removeType,
  sealedAt,
  setAt,
  type AppDefinition,
  type AppIssue,
  type DataAction,
  type DataActionPreview,
  type DataType,
  type RunDataActionRequest,
} from "@realentity/storm-shared";
import { actionTarget, actOn, copyOn, copyProblem, type ActedItem } from "@realentity/storm-steps";
import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { AppFilesService } from "./app-files.service";
import { savingApp } from "./app-lock";
import { AppsService } from "./apps.service";

/** The skipped items a preview lists by key; its count has them all. */
const LISTED = 100;

interface Looked {
  preview: DataActionPreview;
  app: { appId: string; name: string };
  type: DataType;
}

/** What a walk over the data found, or did. */
type Walked = Pick<DataActionPreview, "counts" | "skipped" | "bytes">;

type Copy = Extract<DataAction, { kind: "copyField" }>;

/**
 * M72-T7e: what the user does to a paused App's data, never to the App: a field's values deleted, a type's items, its
 * stage data, its items moved to another stage, or a field copied to another. Each is looked at first (nothing
 * changes), then done after a yes, with the App to itself: looked at again, and done only if it would still do what was
 * seen, in one transaction, in batches. Refused while the App runs, while a run of it isn't over, and while something
 * uses what it deletes (as a save that removes it would be refused). A line in the App's history says what, never a
 * value. No pipeline is told.
 */
@Injectable()
export class AppDataActionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly apps: AppsService,
    private readonly files: AppFilesService,
    private readonly keys: SealKeys,
  ) {}

  async preview(userId: string, appId: string, action: DataAction): Promise<DataActionPreview> {
    return (await this.look(userId, appId, action)).preview;
  }

  async run(userId: string, appId: string, { action, expect }: RunDataActionRequest): Promise<DataActionPreview> {
    // Copies of files made on disk by a run that fails: their rows go with its transaction, so they go too.
    const made: StoredFile[] = [];
    try {
      return await savingApp(this.prisma, userId, appId, async () => {
        const { preview, type } = await this.look(userId, appId, action);
        if (preview.refusals.length > 0) throw new ConflictException({ message: "It can't be done now", errors: preview.refusals, preview });
        if (canonicalJson(preview.counts) !== canonicalJson(expect)) {
          throw new ConflictException({ message: "What it would change has changed since you looked: look again", errors: [], preview });
        }
        await this.walk(userId, appId, action, type, made);
        await this.prisma.client.appDataAction.create({ data: { appId, kind: action.kind, target: preview.target, counts: preview.counts } });
        return preview;
      });
    } catch (error) {
      await this.files.removeMade(made);
      throw error;
    }
  }

  private async look(userId: string, appId: string, action: DataAction): Promise<Looked> {
    const { app: row, version } = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId })) ?? {};
    if (!row || !version) throw new NotFoundException();
    const definition = readAppSource(version.source);
    const app = { appId, name: row.name, acronym: row.acronym };
    const type = Object.hasOwn(definition.types, action.type) ? definition.types[action.type] : undefined;
    if (!type) throw new NotFoundException(`"${row.name}" has no type "${action.type}"`);

    const refusals: AppIssue[] = [];
    const refuse = (message: string, path = "") => refusals.push({ path, message });
    if (!row.pausedAt) refuse(`Pause "${row.name}" first: its data is changed only while it is paused`);
    const runs = await unfinishedRuns(this.prisma.client, userId, app);
    if (runs.length > 0) refuse(`${runs.length === 1 ? "1 run" : `${runs.length} runs`} of it ${runs.length === 1 ? "isn't" : "aren't"} over: let ${runs.length === 1 ? "it" : "them"} finish, or cancel ${runs.length === 1 ? "it" : "them"}`);

    // What a save removing it would leave of the App: a page that would still show it reads it too.
    let without: string | null = null;
    let named: string | undefined;
    // A copy between fields it can't copy between looks at no item.
    let walks = true;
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
      case "copyField": {
        const problem = copyProblem(type, action.from, action.to);
        if (problem) refuse(problem);
        walks = !problem;
        break;
      }
    }
    // Refused for what reads what it deletes: its pipelines, other Apps, and its pages. Not for the App's own rules (its
    // title, a currency, a ref between its types, one type at least): the App doesn't change.
    let mentions: string[] = [];
    if (without !== null || named) {
      const pages = without === null ? [] : checkAppSource(without).errors.filter((e) => e.path === "pages" || e.path.startsWith("pages."));
      if (pages.length > 0) refuse(`Without it, "${row.name}" would have problems: ${pages.map((e) => `${e.path} ${e.message}`).join("; ")}`);
      const uses = await this.apps.usesOf(userId, app, withoutPart(definition, action), named);
      refusals.push(...uses.issues);
      mentions = uses.mentions;
    }
    const walked = walks ? await this.walk(userId, appId, action, type, null) : { counts: { items: 0, values: 0, files: 0, skipped: 0 }, skipped: [], bytes: 0 };
    if (refusals.length === 0 && walked.counts.items === 0) refuse("There is nothing to change");
    return { preview: { target: actionTarget(action), refusals, mentions, ...walked }, app, type };
  }

  /**
   * Counts what it changes; with `made` (where its copies of files go), changes it. A deleted value's files go once
   * nothing in their entity names them.
   */
  private async walk(userId: string, appId: string, action: DataAction, type: DataType, made: StoredFile[] | null): Promise<Walked> {
    const owner = { userId };
    const walked: Walked = { counts: { items: 0, values: 0, files: 0, skipped: 0 }, skipped: [], bytes: 0 };
    // M74-T5b1: the App's ids, once; a type it doesn't have has nothing to change.
    const ids = await appTypes.ids(this.prisma.client, owner, { kind: "app", id: appId });
    const typeId = ids.tryType(action.type);
    if (typeId === null) return walked;
    const scope = { typeId };
    if (action.kind === "deleteItems") {
      const items = await dataItems.count(this.prisma.client, owner, scope);
      const files = await appFiles.countOfType(this.prisma.client, owner, scope);
      if (made) {
        await this.files.removeType(userId, typeId);
        await dataItems.deleteAll(this.prisma.client, owner, scope);
      }
      return { counts: { items, values: 0, files, skipped: 0 }, skipped: [], bytes: 0 };
    }
    const now = new Date();
    for await (const batch of dataItems.batches(this.prisma.client, owner, scope)) {
      const held = await appFiles.ofItems(this.prisma.client, owner, scope, batch.map((e) => e.key));
      for (const entity of batch) {
        const item: ActedItem = { value: entity.value, mine: entity.mine, stage: entity.stage, stageDates: entity.stageDates };
        const own = held.filter((f) => f.key === entity.key);
        const next =
          action.kind === "copyField" ? await this.copying(userId, appId, ids, action, type, entity.key, item, own, walked, made) : this.acting(action, type, item, own, walked, now);
        if (!next || !made) continue;
        const { value, mine, stage, stageDates } = next;
        await dataItems.update(this.prisma.client, owner, entity.id, { value, mine, stage, stageDates });
        if (action.kind !== "copyField") await this.files.release(userId, typeId, entity.key, value, mine);
      }
    }
    return walked;
  }

  /** A delete or a move of one entity: what it leaves, counted; null when nothing changes. */
  private acting(action: Exclude<DataAction, { kind: "deleteItems" | "copyField" }>, type: DataType, item: ActedItem, own: AppFileRow[], walked: Walked, now: Date): ActedItem | null {
    const acted = actOn(action, type, item, now);
    if (!acted) return null;
    walked.counts.items++;
    walked.counts.values += acted.values;
    const named = fileIds(acted.next.value, acted.next.mine);
    walked.counts.files += own.filter((f) => !named.has(f.appFileId)).length;
    return acted.next;
  }

  /**
   * A copy into one entity: what it leaves, counted, or the item skipped and why; null when nothing changes. Its file
   * only when it is its own and on disk; with `made`, a copy of it is the entity's, and text an encrypted field takes
   * is sealed there.
   */
  private async copying(
    userId: string,
    appId: string,
    ids: AppPartIds,
    action: Copy,
    type: DataType,
    key: string,
    item: ActedItem,
    own: AppFileRow[],
    walked: Walked,
    made: StoredFile[] | null,
  ): Promise<ActedItem | null> {
    const skip = (reason: string) => {
      walked.counts.skipped++;
      if (walked.skipped.length < LISTED) walked.skipped.push({ key, reason });
      return null;
    };
    const copied = copyOn(type, action.from, action.to, item);
    if (!copied) return null;
    if ("skip" in copied) return skip(copied.skip);
    const rows: (AppFileRow | null)[] = [];
    for (const { file } of copied.copies) {
      const row = file ? own.find((f) => f.appFileId === file.id) : null;
      if (file && !row) return skip(`${action.from}'s file isn't its own`);
      if (row && !(await this.files.onDisk(row))) return skip(`${action.from}'s file is gone from the disk`);
      rows.push(row ?? null);
    }
    walked.counts.items++;
    walked.counts.values += copied.copies.length;
    for (const row of rows) {
      if (!row) continue;
      walked.counts.files++;
      walked.bytes += row.size;
    }
    if (!made) return copied.next;
    const target = type.fields[action.to];
    for (const [i, { place, value }] of copied.copies.entries()) {
      const row = rows[i];
      let kept: unknown = value;
      if (row) kept = await this.files.copy(userId, ids.field(action.type, action.to), key, row, target.type as FileKind, made);
      else if (target.encrypted && typeof value === "string") kept = sealField(this.keys, sealedAt({ ...ids.field(action.type, action.to), key }), value);
      if (place === "mine") copied.next.mine[action.to] = kept;
      else setAt(copied.next.value, action.to, kept);
    }
    return copied.next;
  }
}

/** The App as it would be without what an action deletes, to check what reads it; whether the App could be so isn't asked. */
function withoutPart(definition: AppDefinition, action: DataAction): AppDefinition {
  const types = { ...definition.types };
  const type = types[action.type];
  if (action.kind === "deleteItems") delete types[action.type];
  else if (action.kind === "deleteField") types[action.type] = { ...type, fields: Object.fromEntries(Object.entries(type.fields).filter(([name]) => name !== action.field)) };
  else if (action.kind === "deleteStages") types[action.type] = { ...type, stages: undefined };
  return { ...definition, types };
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
