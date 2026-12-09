import { SealKeys, sealField } from "@realentity/storm-crypto";
import { apps as appResources, appTypes, collections as collectionResources, dataItems, type NewDataItem } from "@realentity/storm-db";
import {
  checkEntity,
  encryptedFields,
  FILE_KINDS,
  readAppSource,
  sealedAt,
  type AppImportRequest,
  type AppDefinition,
  type AppImportResult,
  type AppImportView,
} from "@realentity/storm-shared";
import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { changingData } from "./app-lock";

/**
 * M33-T5: a collection a pipeline's data.save kept (M13) moved into one of an App's types, when a pipeline grows into an
 * App: its rows become entities, once (a moved one is skipped, so pressing it again moves only what came since).
 */
@Injectable()
export class AppImportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly keys: SealKeys,
  ) {}

  /**
   * The collections this App can take: any with rows, into a type pipelines write. M74-T6d2: named by acronym, shown by
   * title.
   */
  async available(userId: string, app: AppDefinition): Promise<AppImportView[]> {
    if (!Object.values(app.types).some((t) => !t.mine)) return [];
    const collections = (await collectionResources.list(this.prisma.client, { userId })).filter((c) => c.records > 0);
    return collections.map((c) => ({ from: "collection", collection: c.acronym, label: `the "${c.title}" collection`, count: c.records }));
  }

  move(userId: string, appId: string, request: AppImportRequest): Promise<AppImportResult> {
    return changingData(this.prisma, userId, appId, () => this.moveNow(userId, appId, request));
  }

  private async moveNow(userId: string, appId: string, { collection, type }: AppImportRequest): Promise<AppImportResult> {
    const { app: row, version } = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId })) ?? {};
    if (!row || !version) throw new NotFoundException();
    const app = readAppSource(version.source);
    if (!(await this.available(userId, app)).some((i) => i.collection === collection)) {
      throw new ConflictException(`"${app.title}" can't take the "${collection}" collection: it needs a type pipelines write`);
    }
    return this.moveCollection(userId, appId, app, collection, type);
  }

  /**
   * A collection's rows (M33-T5) as entities of a type pipelines write: each value checked as the type says (one
   * without its key or a required field stays behind), a mark of the user's on the row as the yes/no field (mine) of its
   * name (Upgraded → upgraded: true). A row already here (by key) is skipped.
   */
  private async moveCollection(userId: string, appId: string, app: AppDefinition, collection: string, typeName: string): Promise<AppImportResult> {
    const type = Object.hasOwn(app.types, typeName) ? app.types[typeName] : undefined;
    if (!type || type.mine) throw new ConflictException(`"${app.title}" has no type ${typeName} pipelines write`);
    const found = await collectionResources.byAcronym(this.prisma.client, { userId }, collection);
    if (!found) throw new ConflictException(`You have no collection "${collection}"`);
    const records = await collectionResources.records.list(this.prisma.client, { userId }, found.collectionId, { orderBy: { firstSeenAt: "asc" } });
    const ids = await appTypes.ids(this.prisma.client, { userId }, { kind: "app", id: appId });
    const scope = { typeId: ids.type(typeName) };
    const here = new Set(await dataItems.keys(this.prisma.client, { userId }, scope));
    const data: NewDataItem[] = [];
    for (const record of records) {
      const checked = checkEntity(type, record.value as Record<string, unknown>);
      if (checked.rejected || !checked.key || here.has(checked.key)) continue;
      here.add(checked.key);
      // M72-T7e: as data.save writes it: an encrypted field's text sealed for its entity, one sealed elsewhere left out
      // (the api never opens one); a file a row names isn't one of this App's, which only an entity of it has.
      for (const name of encryptedFields(type)) {
        const text = checked.value[name];
        if (typeof text === "string") checked.value[name] = sealField(this.keys, sealedAt({ ...ids.field(typeName, name), key: checked.key }), text);
        else delete checked.value[name];
      }
      for (const [name, field] of Object.entries(type.fields)) if (FILE_KINDS.includes(field.type)) delete checked.value[name];
      const marks = Object.keys((record.marks ?? {}) as Record<string, string>);
      const mine = Object.fromEntries(marks.filter((m) => type.fields[m]?.mine && type.fields[m]?.type === "yesno").map((m) => [m, true]));
      data.push({
        key: checked.key,
        value: checked.value,
        mine,
        ...(type.stages ? { stage: type.stages.initial, stageDates: { [type.stages.initial]: record.firstSeenAt.toISOString() } } : {}),
        firstSeenAt: record.firstSeenAt,
        lastSeenAt: record.lastSeenAt,
        removedAt: record.removedAt,
      });
    }
    await dataItems.createMany(this.prisma.client, { userId }, scope, data);
    return { moved: data.length, skipped: records.length - data.length };
  }
}
