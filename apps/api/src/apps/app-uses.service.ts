import {
  identifiedUses,
  narrowedType,
  readAppSource,
  titleFromAcronym,
  typeTitle,
  useProblems,
  type AppDefinition,
  type DataType,
  type AppUse,
  type AppUseSourceView,
  type AppUsesRequest,
  type AppUsedByView,
  type AppUseView,
} from "@realentity/storm-shared";
import { appTypes, appUses, apps as appResources, type AppPartIds } from "@realentity/storm-db";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";

/**
 * M66: a use as an App's pages read it: chosen and still fitting. The chosen App's id, its type's name, the type
 * narrowed to the declared fields, and its title (by which a ref names one).
 */
export interface ChosenUse {
  appId: string;
  /** M74-T5b1: its type by id, and by acronym (as the chosen App's text names it). */
  typeId: string;
  typeName: string;
  type: DataType;
  fields: string[];
  title: string;
}

/** One of the user's Apps as it is now: its id, name and definition. */
interface InstalledApp {
  appId: string;
  name: string;
  /** M74-T2c2: what a use's `from.app` names it by. */
  acronym: string;
  definition: AppDefinition;
}

/**
 * M66: which of the user's Apps fills each use of another App's type (`uses:`), by id, never by name: chosen at
 * install or in the App's settings. A use is filled only by another App of the same user whose type has the declared
 * fields, none of them encrypted, a credential or a file.
 */
@Injectable()
export class AppUsesService {
  constructor(private readonly prisma: PrismaService) {}

  /** An App's uses, what fills each and what could. */
  async of(userId: string, appId: string): Promise<AppUseView[]> {
    const apps = await this.installed(userId);
    const app = apps.find((a) => a.appId === appId);
    if (!app) throw new NotFoundException();
    const rows = await appUses.ofApps(this.prisma.client, { userId }, [appId]);
    const identified = identifiedUses(app.definition);
    return Object.entries(app.definition.uses ?? {}).map(([name, use]) => {
      const fits = fitting(use, apps, appId, identified.has(name));
      // M74-T4c: the type its `from` names, by its title in the App of that acronym, when the user has it.
      const named = apps.find((a) => a.acronym === use.from.app);
      const fromTitle = named ? titleOf(named.definition, use.from.type) : titleFromAcronym(use.from.type);
      const row = rows.find((r) => r.name === name);
      const owner = row ? apps.find((a) => a.appId === row.sourceAppId) : undefined;
      if (!row || !owner) return { name, use, fromTitle, source: null, problems: [], fits };
      const type = Object.hasOwn(owner.definition.types, row.sourceType) ? owner.definition.types[row.sourceType] : undefined;
      const problems = type ? useProblems(use, type, identified.has(name)) : [`${owner.name} has no type ${row.sourceType} any more`];
      return { name, use, fromTitle, source: { appId: owner.appId, app: owner.name, type: row.sourceType, typeTitle: titleOf(owner.definition, row.sourceType) }, problems, fits };
    });
  }

  /**
   * M66: an App's uses that its pages can read now: chosen, of one of the user's Apps, and still fitting. One not
   * chosen, or no longer fitting, isn't there: a page shows nothing of it (the App's page says why).
   */
  async chosen(userId: string, appId: string, definition: AppDefinition): Promise<Map<string, ChosenUse>> {
    const uses = definition.uses ?? {};
    const found = new Map<string, ChosenUse>();
    const rows = await appUses.ofApps(this.prisma.client, { userId }, [appId]);
    const owners = await this.installed(userId, rows.map((r) => r.sourceAppId));
    const identified = identifiedUses(definition);
    for (const row of rows) {
      const use = Object.hasOwn(uses, row.name) ? uses[row.name] : undefined;
      const owner = owners.find((a) => a.appId === row.sourceAppId);
      const type = owner && Object.hasOwn(owner.definition.types, row.sourceType) ? owner.definition.types[row.sourceType] : undefined;
      if (!use || !owner || !type || useProblems(use, type, identified.has(row.name)).length > 0) continue;
      found.set(row.name, { appId: owner.appId, typeId: row.sourceTypeId, typeName: row.sourceType, type: narrowedType(type, use), fields: use.fields, title: type.titleField ?? type.key });
    }
    return found;
  }

  /** `{ use: { appId, type } }` fills a use (only with what fits it); null clears it. */
  async set(userId: string, appId: string, body: AppUsesRequest): Promise<AppUseView[]> {
    const apps = await this.installed(userId);
    const app = apps.find((a) => a.appId === appId);
    if (!app) throw new NotFoundException();
    const uses = app.definition.uses ?? {};
    const identified = identifiedUses(app.definition);
    const problems: { path: string; message: string }[] = [];
    for (const [name, value] of Object.entries(body)) {
      const use = Object.hasOwn(uses, name) ? uses[name] : undefined;
      if (!use) problems.push({ path: name, message: "isn't one of its uses" });
      else if (value && !fitting(use, apps, appId, identified.has(name)).some((f) => f.appId === value.appId && f.type === value.type))
        problems.push({ path: name, message: unfit(apps, appId, use, value, identified.has(name)) });
    }
    if (problems.length > 0) throw new BadRequestException({ message: "Some uses can't be filled", errors: problems });
    const typeId = this.typeIds(userId);
    for (const [name, value] of Object.entries(body)) {
      if (value === null) await appUses.clear(this.prisma.client, { userId }, { appId, name });
      else await appUses.set(this.prisma.client, { userId }, { appId, name }, { typeId: await typeId(value.appId, value.type) });
    }
    return this.of(userId, appId);
  }

  /**
   * After an App is installed (`before` null) or saved: a use is filled by the App and type its `from` names only when
   * that has just become possible, so a choice the user cleared stays cleared:
   * - the App's own uses that are new (all of them at install), by the App of that acronym (M74-T2c2) when its type fits;
   * - other Apps' uses not filled, when this App is the one they name and it fits now but didn't before (installed, or
   *   given the fields).
   * Never another App by a guess: one named otherwise waits for the user's choice. Its uses gone from its YAML are let go.
   */
  async fillWhereNamed(userId: string, appId: string, before: AppDefinition | null): Promise<void> {
    const apps = await this.installed(userId);
    const app = apps.find((a) => a.appId === appId);
    if (!app) return;
    const rows = await appUses.ofApps(this.prisma.client, { userId }, apps.map((a) => a.appId));
    const uses = app.definition.uses ?? {};
    const gone = rows.filter((r) => r.appId === appId && !Object.hasOwn(uses, r.name));
    if (gone.length > 0) await appUses.drop(this.prisma.client, { userId }, gone.map((r) => r.appUseId));

    const typeId = this.typeIds(userId);
    const fill = async (consumer: InstalledApp, name: string, use: AppUse) => {
      if (rows.some((r) => r.appId === consumer.appId && r.name === name)) return;
      const named = fitting(use, apps, consumer.appId, identifiedUses(consumer.definition).has(name)).filter((f) => isNamed(f, use, apps));
      if (named.length === 1)
        await appUses.add(this.prisma.client, { userId }, { appId: consumer.appId, name }, { typeId: await typeId(named[0].appId, named[0].type) });
    };
    for (const [name, use] of Object.entries(uses)) if (!before?.uses?.[name]) await fill(app, name, use);
    for (const other of apps) {
      if (other.appId === appId) continue;
      const identified = identifiedUses(other.definition);
      for (const [name, use] of Object.entries(other.definition.uses ?? {})) {
        if (use.from.app !== app.acronym || !Object.hasOwn(app.definition.types, use.from.type)) continue;
        if (useProblems(use, app.definition.types[use.from.type], identified.has(name)).length > 0) continue;
        const fitBefore =
          before !== null &&
          Object.hasOwn(before.types, use.from.type) &&
          useProblems(use, before.types[use.from.type], identified.has(name)).length === 0;
        if (!fitBefore) await fill(other, name, use);
      }
    }
  }

  /** M66-T4: the user's other Apps whose uses this App fills: each use, the type it reads and its fields. */
  async usedBy(userId: string, appId: string): Promise<AppUsedByView[]> {
    const rows = await appUses.readersOf(this.prisma.client, { userId }, appId);
    const consumers = await this.installed(userId, [appId, ...rows.map((r) => r.appId)]);
    const source = consumers.find((a) => a.appId === appId);
    return rows
      .flatMap((row) => {
        const consumer = consumers.find((a) => a.appId === row.appId);
        const use = consumer?.definition.uses?.[row.name];
        const shown = source ? titleOf(source.definition, row.sourceType) : titleFromAcronym(row.sourceType);
        return consumer && use ? [{ appId: consumer.appId, app: consumer.name, use: row.name, type: row.sourceType, typeTitle: shown, fields: use.fields }] : [];
      })
      .sort((a, b) => a.app.localeCompare(b.app) || a.use.localeCompare(b.use));
  }

  /**
   * M66-T4: the uses a draft of this App would no longer fit: a type they read renamed or removed, a field they read
   * removed, made encrypted or a file. Each with why; the save goes ahead when I say so, and the App that uses it shows
   * it needs attention until it is chosen again.
   */
  async brokenBy(userId: string, appId: string, draft: AppDefinition): Promise<AppUsedByView[]> {
    const used = await this.usedBy(userId, appId);
    const consumers = await this.installed(userId, [...new Set(used.map((u) => u.appId))]);
    return used.flatMap((u) => {
      const consumer = consumers.find((a) => a.appId === u.appId)!;
      const use = consumer.definition.uses![u.use];
      const type = Object.hasOwn(draft.types, u.type) ? draft.types[u.type] : undefined;
      const problems = type ? useProblems(use, type, identifiedUses(consumer.definition).has(u.use)) : [`it would have no type ${u.type}`];
      // M74-T4c: by its title as the draft has it.
      return problems.length > 0 ? [{ ...u, ...(type ? { typeTitle: typeTitle(type, u.type) } : {}), problems }] : [];
    });
  }

  /** The user's Apps with a current version (`ids`: only these). */
  /** M74-T5b1: a type's id by its App and acronym, each App's ids taken once. */
  private typeIds(userId: string): (appId: string, type: string) => Promise<string> {
    const taken = new Map<string, Promise<AppPartIds>>();
    return async (appId, type) => {
      if (!taken.has(appId)) taken.set(appId, appTypes.ids(this.prisma.client, { userId }, { kind: "app", id: appId }));
      return (await taken.get(appId)!).type(type);
    };
  }

  private async installed(userId: string, ids?: string[]): Promise<InstalledApp[]> {
    const saved = await appResources.listCurrent(this.prisma.client, { userId }, {
      ...(ids ? { where: { appId: { in: ids } } } : {}),
      select: { appId: true, name: true, acronym: true },
    });
    return saved.map(({ app, version }) => ({ appId: app.appId, name: app.name, acronym: app.acronym, definition: readAppSource(version.source) }));
  }
}

/** M74-T4c: a type of an App by its title; one it no longer has, by the title made from its acronym. */
function titleOf(definition: AppDefinition, type: string): string {
  return Object.hasOwn(definition.types, type) ? typeTitle(definition.types[type], type) : titleFromAcronym(type);
}

/** The user's other Apps' types that fit a use: the one `from` names first, then by App and type. */
function fitting(use: AppUse, apps: InstalledApp[], appId: string, identified: boolean): AppUseSourceView[] {
  const fits = apps
    .filter((a) => a.appId !== appId)
    .flatMap((a) =>
      Object.entries(a.definition.types)
        .filter(([, type]) => useProblems(use, type, identified).length === 0)
        .map(([type, def]) => ({ appId: a.appId, app: a.name, type, typeTitle: typeTitle(def, type) })),
    );
  const named = (f: AppUseSourceView) => (isNamed(f, use, apps) ? 0 : 1);
  return fits.sort((a, b) => named(a) - named(b) || a.app.localeCompare(b.app) || a.type.localeCompare(b.type));
}

/** M74-T2c2: whether this is the App (by its acronym) and type a use's `from` names. */
function isNamed(source: AppUseSourceView, use: AppUse, apps: InstalledApp[]): boolean {
  return source.type === use.from.type && apps.find((a) => a.appId === source.appId)?.acronym === use.from.app;
}

/** Why a choice can't fill a use. */
function unfit(apps: InstalledApp[], appId: string, use: AppUse, value: { appId: string; type: string }, identified: boolean): string {
  if (value.appId === appId) return "an App's own types aren't a use: use them directly";
  const owner = apps.find((a) => a.appId === value.appId);
  if (!owner) return "no such App";
  const type = Object.hasOwn(owner.definition.types, value.type) ? owner.definition.types[value.type] : undefined;
  if (!type) return `${owner.name} has no type ${value.type}`;
  return `${owner.name} › ${typeTitle(type, value.type)} doesn't fit: ${useProblems(use, type, identified).join("; ")}`;
}
