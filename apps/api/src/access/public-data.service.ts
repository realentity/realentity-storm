import { apps as appResources, appTypes, dataItems, type DataItem } from "@realentity/storm-db";
import {
  ACRONYM,
  addedByHand,
  caselessFields,
  credentialFields,
  encryptedFields,
  entityItem,
  FILE_KINDS,
  grantAllows,
  matchesAll,
  readAppSource,
  typeTitle,
  valueAt,
  withTextLists,
  type AppDefinition,
  type DataType,
  type PublicAppView,
  type PublicItemsQuery,
  type PublicItemsView,
  type PublicItemView,
  type PublicTypeView,
} from "@realentity/storm-shared";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { type AuthenticatedAccess } from "../auth/public.decorator";
import { PrismaService } from "../database/prisma.service";
import { EntityActionsService } from "../apps/entity-actions.service";
import { AccessGrants } from "./access-grants";

type Item = Record<string, unknown>;

/** Items read for a list at most, before its filter and page (as data.read). */
const READ_MAX = 5000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An App of the token's grants, as it is now: its definition, and its types by acronym and id. */
interface GrantedApp {
  appId: string;
  acronym: string;
  name: string;
  app: AppDefinition;
  /** The App's types: acronym → id. */
  typeIds: Map<string, string>;
}

interface GrantedType extends GrantedApp {
  typeName: string;
  typeId: string;
  type: DataType;
}

/**
 * M81-T2 (notes: public API): an App's data items for the public API, behind the token's grants: what they don't name
 * is a 404, like what isn't there. It reads as data.read does (the same filter), and writes through the same service
 * as the App's pages (EntityActionsService), as the token: the fields it may write are worked out here first. A field
 * of mine, and anything of a type of mine, needs changeMine; credentials, encrypted fields, files and the stage are
 * never written or (the first two) served through it, and a ref may only point at a type the token reads.
 */
@Injectable()
export class PublicDataService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly grants: AccessGrants,
    private readonly actions: EntityActionsService,
  ) {}

  async apps(access: AuthenticatedAccess): Promise<PublicAppView[]> {
    const views: PublicAppView[] = [];
    for (const appId of this.grants.appIds(access)) {
      const found = await this.tryApp(access, appId);
      if (!found) continue;
      views.push({
        appId: found.appId,
        acronym: found.acronym,
        name: found.name,
        types: [...found.typeIds]
          .filter(([, typeId]) => this.grants.seesType(access, found.appId, typeId))
          .map(([acronym, typeId]) => ({ typeId, acronym, title: Object.hasOwn(found.app.types, acronym) ? typeTitle(found.app.types[acronym], acronym) : acronym })),
        run: grantAllows(access.grants, found.appId, null, "run"),
      });
    }
    return views.sort((a, b) => a.name.localeCompare(b.name));
  }

  async types(access: AuthenticatedAccess, appRef: string): Promise<PublicTypeView[]> {
    const found = await this.app(access, appRef);
    return [...found.typeIds]
      .filter(([, typeId]) => this.grants.seesType(access, found.appId, typeId))
      .map(([typeName, typeId]) => this.typeView(access, { ...found, typeName, typeId, type: found.app.types[typeName] }))
      .filter((view): view is PublicTypeView => view !== null);
  }

  async list(access: AuthenticatedAccess, appRef: string, typeRef: string, query: PublicItemsQuery): Promise<PublicItemsView> {
    const found = await this.type(access, appRef, typeRef, "read");
    const rows = await dataItems.list(this.prisma.client, { userId: access.userId }, { typeId: found.typeId }, { removed: false, order: "firstSeen", take: READ_MAX });
    const caseless = caselessFields(found.type);
    let entries = rows.map((row) => ({ row, item: this.readable(found, row) }));
    if (query.where.length > 0) {
      for (const condition of query.where) this.readableField(found, condition.field);
      entries = entries.filter(({ item }) => matchesAll(item, query.where, { caseless }));
    }
    if (query.sort) {
      const by = query.sort.replace(/^-/, "");
      if (!by.startsWith("@")) this.readableField(found, by);
      const desc = query.sort.startsWith("-");
      const valueOf = (entry: (typeof entries)[number]): unknown =>
        by === "@firstSeen" ? entry.row.firstSeenAt.toISOString() : by === "@lastSeen" ? entry.row.lastSeenAt.toISOString() : valueAt(entry.item, by);
      entries.sort((a, b) => order(valueOf(a), valueOf(b), desc));
    }
    return {
      items: entries.slice(query.offset, query.offset + query.limit).map(({ row, item }) => this.itemView(found, row, item)),
      total: entries.length,
      offset: query.offset,
      limit: query.limit,
    };
  }

  async get(access: AuthenticatedAccess, appRef: string, typeRef: string, key: string): Promise<PublicItemView> {
    const found = await this.type(access, appRef, typeRef, "read");
    return this.view(access, found, key);
  }

  async add(access: AuthenticatedAccess, appRef: string, typeRef: string, values: Item): Promise<PublicItemView | { key: string }> {
    const found = await this.type(access, appRef, typeRef, "write");
    const fields = this.writable(access, found, values, true);
    const key = await this.actions.create(access.userId, found.appId, found.typeName, values, this.author(access, fields));
    return this.answer(access, found, key);
  }

  async change(access: AuthenticatedAccess, appRef: string, typeRef: string, key: string, values: Item): Promise<PublicItemView | { key: string }> {
    const found = await this.type(access, appRef, typeRef, "write");
    if (Object.hasOwn(values, found.type.key)) throw new BadRequestException(`${found.type.key} is the key: an item's key isn't changed`);
    const fields = this.writable(access, found, values, false);
    await this.existing(access, found, key);
    await this.actions.saveValues(access.userId, found.appId, found.typeName, key, values, this.author(access, fields));
    return this.answer(access, found, key);
  }

  async remove(access: AuthenticatedAccess, appRef: string, typeRef: string, key: string, force: boolean): Promise<void> {
    const found = await this.type(access, appRef, typeRef, "write");
    if (found.type.mine) this.mineAllowed(access, found, `${found.typeName} is a type of mine`);
    const row = await this.existing(access, found, key);
    // Deleting an item deletes what you wrote in it: with a value in a field of mine, that needs changeMine.
    const mineFields = Object.entries(found.type.fields).filter(([, field]) => field.mine).map(([name]) => name);
    const item = entityItem(row.value, row.mine);
    if (mineFields.some((name) => !empty(item[name]))) this.mineAllowed(access, found, `${key} holds fields of mine`);
    // Deleting although others point at it leaves them pointing at nothing, in types the token may not see: only with
    // write on each of the App's types.
    if (force && ![...found.typeIds.values()].every((typeId) => grantAllows(access.grants, found.appId, typeId, "write")))
      throw new ForbiddenException("force needs write on each of the App's types: other items may point at it");
    try {
      await this.actions.remove(access.userId, found.appId, found.typeName, key, force);
    } catch (error) {
      // What points at it may be types the token doesn't see: said without naming them.
      if (error instanceof ConflictException) throw new ConflictException("Other items point at it: delete it with force=true to delete it anyway");
      throw error;
    }
  }

  // —— the App and the type, by the grants ——

  /** The App by its id or acronym, if the grants name it; else 404. */
  private async app(access: AuthenticatedAccess, ref: string): Promise<GrantedApp> {
    const signature = UUID.test(ref) ? { kind: "app" as const, id: ref } : ACRONYM.test(ref) ? { kind: "app" as const, acronym: ref, scope: { userId: access.userId } } : null;
    if (!signature) throw new NotFoundException();
    const row = await appResources.tryGet(this.prisma.client, { userId: access.userId }, signature, { select: { appId: true } });
    if (!row) throw new NotFoundException();
    this.grants.assertApp(access, row.appId);
    const found = await this.tryApp(access, row.appId);
    if (!found) throw new NotFoundException();
    return found;
  }

  private async tryApp(access: AuthenticatedAccess, appId: string): Promise<GrantedApp | null> {
    const current = await appResources.tryCurrent(this.prisma.client, { userId: access.userId }, { kind: "app", id: appId });
    if (!current?.app || !current.version) return null;
    const kept = await appTypes.list(this.prisma.client, { userId: access.userId }, { kind: "app", id: appId });
    const app = readAppSource(current.version.source);
    return {
      appId,
      acronym: current.app.acronym,
      name: current.app.name,
      app,
      typeIds: new Map(kept.filter((type) => Object.hasOwn(app.types, type.acronym)).map((type) => [type.acronym, type.id])),
    };
  }

  /** The App's type by its id or acronym, with the right asked; else 404 (what isn't granted is as if not there). */
  private async type(access: AuthenticatedAccess, appRef: string, typeRef: string, right: "read" | "write"): Promise<GrantedType> {
    const found = await this.app(access, appRef);
    const entry = [...found.typeIds].find(([acronym, typeId]) => typeId === typeRef || acronym === typeRef);
    if (!entry) throw new NotFoundException();
    const [typeName, typeId] = entry;
    if (!this.grants.seesType(access, found.appId, typeId)) throw new NotFoundException();
    // Seen, but without the right asked: refused as not there too.
    this.grants.assert(access, found.appId, typeId, right);
    return { ...found, typeName, typeId, type: found.app.types[typeName] };
  }

  private typeView(access: AuthenticatedAccess, found: GrantedType): PublicTypeView | null {
    const { type } = found;
    const hidden = new Set([...credentialFields(type), ...encryptedFields(type)]);
    return {
      typeId: found.typeId,
      acronym: found.typeName,
      title: typeTitle(type, found.typeName),
      key: type.key,
      mine: type.mine === true,
      addedByHand: addedByHand(found.app, found.typeName),
      stages: type.stages ? { field: type.stages.field, states: [...type.stages.states], initial: type.stages.initial } : null,
      fields: Object.entries(type.fields)
        .filter(([name]) => !hidden.has(name))
        .map(([name, field]) => ({
          name,
          label: field.label ?? null,
          type: field.type,
          required: field.required,
          mine: type.mine === true || field.mine,
          values: field.values ? [...field.values] : null,
          to: field.to ?? null,
        })),
      rights: {
        read: grantAllows(access.grants, found.appId, found.typeId, "read"),
        write: grantAllows(access.grants, found.appId, found.typeId, "write"),
        changeMine: grantAllows(access.grants, found.appId, found.typeId, "changeMine"),
      },
    };
  }

  // —— reading ——

  /** An item as the token reads it: the user's values over the pipelines', its declared fields only, never a credential or an encrypted field. */
  private readable(found: GrantedType, row: DataItem): Item {
    const { type } = found;
    const item = withTextLists(type, entityItem(row.value, row.mine));
    const hidden = new Set([...credentialFields(type), ...encryptedFields(type)]);
    return Object.fromEntries(Object.entries(item).filter(([name]) => Object.hasOwn(type.fields, name) && !hidden.has(name)));
  }

  /** A field a filter or a sort names: one of the type's that is served; else refused. */
  private readableField(found: GrantedType, path: string): void {
    const name = path.split(".")[0];
    const hidden = new Set([...credentialFields(found.type), ...encryptedFields(found.type)]);
    if (!Object.hasOwn(found.type.fields, name) || hidden.has(name)) throw new BadRequestException(`${found.typeName} has no field ${name} to filter or sort by`);
  }

  private itemView(found: GrantedType, row: DataItem, item: Item): PublicItemView {
    return {
      key: row.key,
      values: item,
      stage: found.type.stages ? row.stage : null,
      firstSeenAt: row.firstSeenAt.toISOString(),
      lastSeenAt: row.lastSeenAt.toISOString(),
    };
  }

  private async view(access: AuthenticatedAccess, found: GrantedType, key: string): Promise<PublicItemView> {
    const row = await this.existing(access, found, key);
    return this.itemView(found, row, this.readable(found, row));
  }

  /** After a write: the item, if the token may read it; else only its key. */
  private async answer(access: AuthenticatedAccess, found: GrantedType, key: string): Promise<PublicItemView | { key: string }> {
    return grantAllows(access.grants, found.appId, found.typeId, "read") ? this.view(access, found, key) : { key };
  }

  private async existing(access: AuthenticatedAccess, found: GrantedType, key: string): Promise<DataItem> {
    const row = await dataItems.tryGet(this.prisma.client, { userId: access.userId }, { typeId: found.typeId, key });
    if (!row || row.removedAt) throw new NotFoundException();
    return row;
  }

  // —— writing ——

  /**
   * The fields the token may write here, checked against what it sends: every one a field of the type, none it can't
   * write through the API, a field of mine only with changeMine, a ref only to a type it reads.
   */
  private writable(access: AuthenticatedAccess, found: GrantedType, values: Item, adding: boolean): string[] {
    const { type } = found;
    if (type.mine) this.mineAllowed(access, found, `${found.typeName} is a type of mine`);
    const closed = new Set([...credentialFields(type), ...encryptedFields(type), ...(type.stages ? [type.stages.field] : [])]);
    for (const [name, field] of Object.entries(type.fields)) if (FILE_KINDS.includes(field.type)) closed.add(name);
    const changeMine = grantAllows(access.grants, found.appId, found.typeId, "changeMine");
    for (const name of Object.keys(values)) {
      const field = Object.hasOwn(type.fields, name) ? type.fields[name] : undefined;
      if (!field) throw new BadRequestException(`${found.typeName} has no field ${name}`);
      if (closed.has(name)) throw new BadRequestException(`${name} isn't written through the API (a credential, an encrypted field, a file or the stage)`);
      if (field.mine && !changeMine) this.mineAllowed(access, found, `${name} is a field of mine`);
      if (field.to) this.refAllowed(access, found, name, field.to);
    }
    // A ref that matches a field written is checked again against what it points at: its answer would say what that
    // holds, so it too needs read on the type it points at.
    for (const [name, field] of Object.entries(type.fields))
      if (field.to && field.match !== undefined && Object.hasOwn(values, field.match)) this.refAllowed(access, found, name, field.to);
    return Object.keys(type.fields).filter((name) => !closed.has(name) && (changeMine || !type.fields[name].mine) && (adding || name !== type.key));
  }

  private mineAllowed(access: AuthenticatedAccess, found: GrantedType, what: string): void {
    if (!grantAllows(access.grants, found.appId, found.typeId, "changeMine"))
      throw new ForbiddenException(`${what}: the token needs changeMine on ${found.typeName} to change it`);
  }

  /** A ref may point only at a type of the same App that the token reads: else it could learn what another type holds. */
  private refAllowed(access: AuthenticatedAccess, found: GrantedType, field: string, to: string): void {
    const typeId = found.typeIds.get(to);
    if (!typeId || !grantAllows(access.grants, found.appId, typeId, "read"))
      throw new ForbiddenException(`${field} points at ${to}: the token needs read on it to set ${field}`);
  }

  private author(access: AuthenticatedAccess, fields: string[]) {
    return { by: "token" as const, token: { id: access.accessTokenId, name: access.name }, fields };
  }
}

/** Numbers as numbers, the rest as text; a missing value last either way (as data.read). */
export function order(a: unknown, b: unknown, desc: boolean): number {
  const missing = (v: unknown) => v === undefined || v === null || v === "";
  if (missing(a) || missing(b)) return missing(a) === missing(b) ? 0 : missing(a) ? 1 : -1;
  const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  const result = typeof a === "number" && typeof b === "number" ? a - b : text(a).localeCompare(text(b));
  return desc ? -result : result;
}

/** No value: missing, null, an empty text or list. */
export function empty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}
