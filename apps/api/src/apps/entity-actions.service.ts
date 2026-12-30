import { SealKeys, sealField } from "@realentity/storm-crypto";
import {
  apps as appResources,
  appTypes,
  credentials as credentialResources,
  dataItems,
  pipelines as pipelineResources,
  type AppPartIds,
  type DataItem,
} from "@realentity/storm-db";
import { JobQueue } from "@realentity/storm-queue";
import {
  actionApplies,
  addedByHand,
  autoKey,
  newKey,
  canMove,
  canonicalJson,
  checkFormValues,
  comparableSealed,
  credentialAt,
  credentialFields,
  encryptedFields,
  hostMatches,
  sealedAt,
  entityItem,
  entityValueAt,
  FILE_KINDS,
  fieldApplies,
  isEventTrigger,
  isRefField,
  isWebhookTrigger,
  listPageOf,
  readAppSource,
  titleFromAcronym,
  typeTitle,
  viewPageOf,
  type AppDefinition,
  type AppRefs,
  type CompiledDefinition,
  type DataType,
  type EntityActionDef,
  type RunDetailView,
  appAcronym,
} from "@realentity/storm-shared";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { RunsService } from "../runs/runs.service";
import { AppFilesService } from "./app-files.service";
import { changingData, holdItems } from "./app-lock";
import { AppUsesService } from "./app-uses.service";

type Item = Record<string, unknown>;

/**
 * M81: who makes a change: the user on the App's pages (the form's fields), or a program with an access token, through
 * the public API: the fields it may write, as its grants allow them (checked before), and the token, which the App's
 * pipelines are told (entity.changed, by: token).
 */
export type ChangeAuthor = { by: "me" } | { by: "token"; token: { id: string; name: string }; fields: string[] };
const ME: ChangeAuthor = { by: "me" };

/** M46: a type's file and image fields. */
function fileFields(type: DataType): string[] {
  return Object.entries(type.fields).flatMap(([name, f]) => (FILE_KINDS.includes(f.type) ? [name] : []));
}

/**
 * What the user does on an App's pages (M32): their fields on an entity's form, its stage moved as its moves allow them,
 * entities of a type of mine added and deleted, and buttons that start pipelines. Each change tells the App's pipelines
 * (entity.changed, by: me) once it is saved; a button's run is an ordinary one: gates, the policy and the kill switch
 * hold. No change is made during a save of the App, and each is by the App as it is then (M72-T7).
 */
@Injectable()
export class EntityActionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: JobQueue,
    private readonly runs: RunsService,
    private readonly files: AppFilesService,
    private readonly keys: SealKeys,
    private readonly uses: AppUsesService,
  ) {}

  /**
   * The fields on the entity's form; null or "" clears one, so a field pipelines write too shows theirs again (M45:
   * Reset).
   */
  saveValues(userId: string, appId: string, typeName: string, key: string, values: Item, author: ChangeAuthor = ME): Promise<void> {
    return changingData(this.prisma, userId, appId, () => this.writeValues(userId, appId, typeName, key, values, author));
  }

  private async writeValues(userId: string, appId: string, typeName: string, key: string, values: Item, author: ChangeAuthor): Promise<void> {
    const { app, type, ids, typeId } = await this.app(userId, appId, typeName);
    const entity = await this.held(userId, typeId, key);
    const allowed = author.by === "token" ? author.fields.filter((f) => f !== type.key) : viewPageOf(app, typeName).form.map((f) => f.field);
    const checked = this.sealed(
      ids,
      typeName,
      key,
      type,
      await this.files.attach(userId, ids, typeName, key, this.check(type, allowed, values), fileFields(type)),
    );
    // M56: a ref matching another field is checked against the entity as it will be.
    await this.checkRefs(userId, appId, app, ids, type, checked, { ...this.item(type, entity), ...checked });
    const mine = { ...entity.mine };
    for (const [field, value] of Object.entries(checked)) {
      if (value === null) delete mine[field];
      else mine[field] = value;
    }
    const before = this.item(type, entity);
    await dataItems.update(this.prisma.client, { userId }, entity.id, { mine });
    // M46: a file replaced or cleared goes; one a pipeline's value still names stays.
    await this.files.release(userId, typeId, key, entity.value, mine);
    const after = this.item(type, { ...entity, mine });
    const changed = Object.keys(checked).filter(
      (f) =>
        canonicalJson(comparableSealed(entityValueAt(before, f) ?? null)) !==
        canonicalJson(comparableSealed(entityValueAt(after, f) ?? null)),
    );
    if (changed.length > 0) await this.tell(userId, appId, ids, app, typeName, key, after, before, changed, null, author);
  }

  /** Moves its stage, as a move by: [me] allows; the date it first reached a state is kept. */
  move(userId: string, appId: string, typeName: string, key: string, to: string): Promise<void> {
    return changingData(this.prisma, userId, appId, () => this.moveHeld(userId, appId, typeName, key, to));
  }

  private async moveHeld(userId: string, appId: string, typeName: string, key: string, to: string): Promise<void> {
    const { app, type, ids, typeId } = await this.app(userId, appId, typeName);
    const stages = type.stages;
    if (!stages) throw new NotFoundException(`${typeName} has no stages`);
    const entity = await this.held(userId, typeId, key);
    const from = entity.stage ?? stages.initial;
    if (from === to) return;
    if (!canMove(stages, from, to, "me")) throw new ConflictException(`${typeName} can't move from ${from} to ${to}`);
    const stageDates = { ...entity.stageDates };
    stageDates[to] ??= new Date().toISOString();
    const before = this.item(type, entity);
    await dataItems.update(this.prisma.client, { userId }, entity.id, { stage: to, stageDates });
    const after = this.item(type, { ...entity, stage: to });
    await this.tell(userId, appId, ids, app, typeName, key, after, before, [stages.field], { from, to });
  }

  /**
   * An entity added by hand, from its list's form (M32: a type of mine, every field; M45: a list with `add`, its key and
   * its form's fields). What I set is kept as mine, over what a pipeline writes later.
   */
  create(userId: string, appId: string, typeName: string, values: Item, author: ChangeAuthor = ME): Promise<string> {
    return changingData(this.prisma, userId, appId, () => this.add(userId, appId, typeName, values, author));
  }

  private async add(userId: string, appId: string, typeName: string, values: Item, author: ChangeAuthor): Promise<string> {
    const { app, type, ids, typeId } = await this.app(userId, appId, typeName);
    if (!addedByHand(app, typeName)) throw new ConflictException(`${typeName} is added by pipelines; its list doesn't add one by hand`);
    const allowed = author.by === "token" ? author.fields : listPageOf(app, typeName).create!.map((f) => f.field);
    let checked = this.check(type, allowed, values);
    await this.checkRefs(userId, appId, app, ids, type, checked, checked);
    // M48: a key Storm makes.
    if (autoKey(type)) checked = { ...checked, [type.key]: await this.freshKey(userId, typeId) };
    const missing = Object.entries(type.fields).filter(
      ([name, f]) =>
        ((f.required && fieldApplies(f, checked)) || name === type.key) && allowed.includes(name) && (checked[name] ?? null) === null,
    );
    if (missing.length > 0) {
      throw new BadRequestException({
        message: "Some fields are required",
        errors: missing.map(([name]) => ({ path: name, message: "is required" })),
      });
    }
    const keyValue = checked[type.key];
    const key = typeof keyValue === "number" ? String(keyValue) : (keyValue as string);
    const stage = type.stages?.initial ?? null;
    const now = new Date();
    const existing = await dataItems.tryGet(this.prisma.client, { userId }, { typeId, key });
    if (existing) throw new ConflictException(`There is already a ${typeName} "${key}"`);
    checked = this.sealed(ids, typeName, key, type, await this.files.attach(userId, ids, typeName, key, checked, fileFields(type)));
    const mine = Object.fromEntries(Object.entries(checked).filter(([name, value]) => name !== type.key && value !== null));
    const created = await dataItems.create(this.prisma.client, { userId }, { typeId }, {
      key,
      value: { [type.key]: keyValue },
      mine,
      stage,
      stageDates: stage ? { [stage]: now.toISOString() } : {},
    });
    const item = this.item(type, created);
    await this.tell(
      userId,
      appId,
      ids,
      app,
      typeName,
      key,
      item,
      null,
      Object.keys(type.fields).filter((f) => entityValueAt(item, f) != null),
      stage ? { from: null, to: stage } : null,
      author,
    );
    return key;
  }

  /** M48: a key no entity of the type has yet. */
  private async freshKey(userId: string, typeId: string): Promise<string> {
    for (;;) {
      const key = newKey();
      if (!(await dataItems.tryGet(this.prisma.client, { userId }, { typeId, key }))) return key;
    }
  }

  /** An entity deleted by hand: of a type of mine, or one added by hand (M45). */
  remove(userId: string, appId: string, typeName: string, key: string, force = false): Promise<void> {
    return changingData(this.prisma, userId, appId, () => this.removeHeld(userId, appId, typeName, key, force));
  }

  private async removeHeld(userId: string, appId: string, typeName: string, key: string, force: boolean): Promise<void> {
    const { app, ids, typeId } = await this.app(userId, appId, typeName);
    if (!addedByHand(app, typeName)) throw new ConflictException(`${typeName} is kept by pipelines; its list doesn't delete one by hand`);
    const entity = await this.held(userId, typeId, key);
    // M55: what points at it keeps its key, now pointing at nothing: said first, deleted only when asked again.
    if (!force) {
      const pointing = await this.pointingAt(userId, ids, app, typeName, key);
      if (pointing.length > 0) {
        throw new ConflictException({ message: `${pointing.join(" and ")} point at it`, referencedBy: pointing });
      }
    }
    await dataItems.delete(this.prisma.client, { userId }, entity.id);
    await this.files.removeEntity(userId, typeId, key);
  }

  /**
   * A button: a list's (no key) starts a manual or scheduled pipeline as a manual run; an entity's starts one triggered
   * by { on: entity.action } of the same App, with the entity as {{trigger.item}}, while its `when` holds.
   */
  async act(userId: string, appId: string, typeName: string, index: number, key: string | undefined): Promise<RunDetailView> {
    const { app, type, refs, ids, typeId } = await this.app(userId, appId, typeName);
    const action = key === undefined ? listPageOf(app, typeName).actions[index] : viewPageOf(app, typeName).actions[index];
    if (!action) throw new NotFoundException();
    // M39-T3: the pipeline the App's version was saved with, by id. M72-T10: one bound to none starts none, until it is
    // chosen.
    const id = refs?.pipelines[action.run];
    if (!id) throw new NotFoundException(`No pipeline is chosen for "${action.run}": choose it in the App`);
    const found = await pipelineResources.tryCurrent(this.prisma.client, { userId }, { kind: "pipeline", id });
    if (!found?.version) throw new NotFoundException(`The pipeline "${action.run}" isn't saved any more`);
    const { pipeline: target, version } = found;
    const definition = version.definition as unknown as CompiledDefinition;
    const trigger = definition.trigger;

    if (key === undefined) {
      if (isEventTrigger(trigger) || isWebhookTrigger(trigger)) {
        throw new ConflictException(`"${target.name}" is started by an event or a webhook, not by a button`);
      }
      return this.runs.start(userId, target.pipelineId, false);
    }
    if (!isEventTrigger(trigger) || trigger.on !== "entity.action") {
      throw new ConflictException(`"${target.name}" isn't triggered by { on: entity.action }, so an entity's button can't start it`);
    }
    const ofThisApp = definition.refs?.appId ? definition.refs.appId === appId : definition.app === appAcronym(app);
    if (!ofThisApp || (trigger.type && trigger.type !== typeName)) {
      throw new ConflictException(
        `"${target.name}" takes ${trigger.type ?? "entities"} of "${definition.app ?? "no App"}", not ${typeName} of "${app.title}"`,
      );
    }
    // M74-T5c: the type as the pipeline's version was saved with it, not one removed and made again since (a 409).
    if (definition.refs?.types) (await appTypes.ids(this.prisma.client, { userId }, { kind: "app", id: appId }, definition.refs.types)).type(typeName);
    const entity = await this.entity(userId, typeId, key);
    const item = this.handles(ids, typeName, key, type, this.item(type, entity));
    if (!actionApplies({ when: (action as EntityActionDef).when }, item, entityValueAt)) {
      throw new ConflictException(`"${action.label}" doesn't apply to this ${typeName} now`);
    }
    return this.runs.startVersion(userId, version.pipelineVersionId, false, "view", {
      app: app.title,
      type: typeName,
      key,
      item,
      action: action.label,
    });
  }

  /** M55: "3 Entries", "1 Bundle": the entities of each type whose ref field holds this one's key. */
  private async pointingAt(userId: string, ids: AppPartIds, app: AppDefinition, typeName: string, key: string): Promise<string[]> {
    const said: string[] = [];
    for (const [name, other] of Object.entries(app.types)) {
      const fields = Object.entries(other.fields)
        .filter(([, f]) => isRefField(f) && f.to === typeName)
        .map(([f]) => f);
      const typeId = ids.tryType(name);
      if (fields.length === 0 || typeId === null) continue;
      const rows = await dataItems.list(this.prisma.client, { userId }, { typeId }, { removed: false });
      const holds = (value: unknown) => (Array.isArray(value) ? value.includes(key) : value === key);
      const count = rows.filter((r) => fields.some((f) => holds(entityValueAt(entityItem(r.value, r.mine), f)))).length;
      // M74-T4b2: by the type's title, what people read.
      const shown = typeTitle(other, name);
      if (count > 0) said.push(`${count} ${count === 1 ? shown : `${shown}s`}`);
    }
    return said;
  }

  /**
   * M55: a ref set on a form points at an entity of its type that is there; M56: each of a list of refs, and one that
   * matches another field (an Entry's path) is one with that field as the entity has it (`as`: as it will be saved).
   */
  private async checkRefs(userId: string, appId: string, app: AppDefinition, ids: AppPartIds, type: DataType, values: Item, as: Item): Promise<void> {
    const errors: { path: string; message: string }[] = [];
    // M57: a credential of the user's, allowed on the host the field is for.
    for (const name of credentialFields(type)) {
      const id = values[name];
      if (typeof id !== "string") continue;
      const credential = await credentialResources.tryGet(this.prisma.client, { userId }, id);
      const host = type.fields[name].for!;
      if (!credential) errors.push({ path: name, message: "isn't one of your credentials" });
      else if (!hostMatches(host, credential.allowedHosts))
        errors.push({ path: name, message: `${credential.name} isn't allowed on ${host}` });
    }
    // A changed project re-checks the path that matches it, although the path wasn't changed.
    const names = Object.entries(type.fields)
      .filter(([name, f]) => name in values || (f.match !== undefined && f.match in values))
      .map(([name]) => name);
    for (const name of names) {
      const field = type.fields[name];
      const value = name in values ? values[name] : entityValueAt(as, name);
      if (!isRefField(field) || !field.to || value === null || value === undefined) continue;
      const keys = (Array.isArray(value) ? value : [value]).map(String);
      // M66: a ref to a use points at an entity of the App chosen for it (a ref to a use never matches).
      let typeId = ids.tryType(field.to);
      if (app.uses && Object.hasOwn(app.uses, field.to)) {
        const chosen = (await this.uses.chosen(userId, appId, app)).get(field.to);
        if (!chosen) {
          errors.push({ path: name, message: `${field.to} isn't chosen yet: choose which of your Apps it comes from, on ${app.title}'s page` });
          continue;
        }
        typeId = chosen.typeId;
      }
      const there = typeId === null ? [] : await dataItems.list(this.prisma.client, { userId }, { typeId }, { keys, removed: false });
      // M74-T4b2: the type it points at by its title (a use by the one its name makes): "the Bills", never "the bills".
      const shown = `${Object.hasOwn(app.types, field.to) ? typeTitle(app.types[field.to], field.to) : titleFromAcronym(field.to)}s`;
      const missing = keys.filter((k) => !there.some((t) => t.key === k));
      if (missing.length > 0) {
        errors.push({ path: name, message: `isn't one of the ${shown}${Array.isArray(value) ? `: ${missing.join(", ")}` : ""}` });
        continue;
      }
      const wanted = field.match ? entityValueAt(as, field.match) : undefined;
      const other = field.match ? there.filter((t) => entityValueAt(entityItem(t.value, t.mine), field.match!) !== wanted) : [];
      if (other.length > 0) errors.push({ path: name, message: `isn't one of this ${field.match}'s ${shown}` });
    }
    if (errors.length > 0) throw new BadRequestException({ message: "Some values can't be saved", errors });
  }

  private check(type: DataType, allowed: string[], values: Item): Item {
    const { values: checked, problems } = checkFormValues(type, allowed, values);
    if (problems.length > 0) {
      throw new BadRequestException({
        message: "Some values can't be saved",
        errors: problems.map((p) => ({ path: p.field, message: p.message })),
      });
    }
    return checked;
  }

  /** M52: an encrypted field's text sealed for this entity: the api seals, never opens (docs/design.md §7). */
  private sealed(ids: AppPartIds, typeName: string, key: string, type: DataType, values: Item): Item {
    const out = { ...values };
    for (const field of encryptedFields(type)) {
      const value = out[field];
      if (typeof value === "string") out[field] = sealField(this.keys, sealedAt({ ...ids.field(typeName, field), key }), value);
    }
    return out;
  }

  /**
   * M57: an item as a pipeline gets it (its trigger): a credential field as a handle (its id sealed, as data.read gives
   * it), opened only by the worker as a request sends it.
   */
  private handles(ids: AppPartIds, typeName: string, key: string, type: DataType, item: Item): Item {
    const out = { ...item };
    for (const field of credentialFields(type)) {
      const id = out[field];
      if (typeof id === "string") out[field] = sealField(this.keys, credentialAt({ ...ids.field(typeName, field), key }), id);
      else delete out[field];
    }
    return out;
  }

  private item(type: DataType, entity: Pick<DataItem, "value" | "mine" | "stage">): Item {
    return entityItem(entity.value, entity.mine, type.stages ? { field: type.stages.field, value: entity.stage } : undefined);
  }

  /**
   * entity.changed, by me: the App's pipelines watching the type start (the api queues it for the worker, over its own
   * connection: once the change is saved, so none starts before it or for one that wasn't).
   */
  private async tell(
    userId: string,
    appId: string,
    ids: AppPartIds,
    app: AppDefinition,
    type: string,
    key: string,
    item: Item,
    before: Item | null,
    changed: string[],
    stage: { from: string | null; to: string } | null,
    author: ChangeAuthor = ME,
  ): Promise<void> {
    const dataType = app.types[type];
    const data = {
      app: app.title,
      appId,
      type,
      key,
      item: this.handles(ids, type, key, dataType, item),
      before: before ? this.handles(ids, type, key, dataType, before) : null,
      changed,
      by: author.by,
      ...(author.by === "token" ? { token: author.token } : {}),
      stage,
    };
    await this.prisma.afterCommit(async () => {
      await this.queue.enqueueEvent({ userId, event: "entity.changed", data, source: { depth: 0 } });
    });
  }

  /** The App as it is now, its type, and (M74-T5b1) its ids, taken once: the type's, and the others' for what it reads. */
  private async app(
    userId: string,
    appId: string,
    typeName: string,
  ): Promise<{ app: AppDefinition; type: DataType; refs: AppRefs | null; ids: AppPartIds; typeId: string }> {
    const { app: row, version } = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId })) ?? {};
    if (!row || !version) throw new NotFoundException();
    const app = readAppSource(version.source);
    const type = Object.hasOwn(app.types, typeName) ? app.types[typeName] : undefined;
    const ids = await appTypes.ids(this.prisma.client, { userId }, { kind: "app", id: appId });
    const typeId = ids.tryType(typeName);
    if (!type || typeId === null) throw new NotFoundException(`"${app.title}" has no type "${typeName}"`);
    return { app, type, refs: version.refs as AppRefs | null, ids, typeId };
  }

  /** The entity to change, locked before it is read: what it holds stays so until it is saved (M72-T7). */
  private async held(userId: string, typeId: string, key: string): Promise<DataItem> {
    await holdItems(this.prisma, userId, [typeId], [key]);
    return this.entity(userId, typeId, key);
  }

  private async entity(userId: string, typeId: string, key: string): Promise<DataItem> {
    const entity = await dataItems.tryGet(this.prisma.client, { userId }, { typeId, key });
    if (!entity) throw new NotFoundException();
    return entity;
  }
}
