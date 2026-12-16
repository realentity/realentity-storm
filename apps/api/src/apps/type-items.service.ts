import { apps as appResources, appTypes, collections as collectionResources, credentials as credentialResources, dataItems } from "@realentity/storm-db";
import {
  CHART_SERIES,
  declaredOnly,
  fieldOf,
  isRefField,
  listPageOf,
  readAppSource,
  type AppDefinition,
  type AppListQueryParsed,
  type AppListView,
  type AppPageHeader,
  type PageFilter,
  type PageSource,
  type ViewChart,
  type ViewRow,
} from "@realentity/storm-shared";
import { Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { AppUsesService, type ChosenUse } from "./app-uses.service";
import { choicesOf, listOf, MAX_ROWS, rowOf, text, type SourceOf } from "./type-list";

/**
 * M68-T1: a type's items, read once for every page that shows them: an App's own (up to MAX_ROWS, the newest first) or a
 * use's (the chosen App's, its declared fields only), their refs and credentials named, and the list of them a query
 * asks for (type-list.ts). Used by the App pages and the Data page, and by a public API when there is one: nothing of
 * HTTP in it but a NotFoundException for what isn't the user's.
 */
@Injectable()
export class TypeItemsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly uses: AppUsesService,
  ) {}

  async header(userId: string, appId: string, type: string): Promise<{ header: AppPageHeader; definition: AppDefinition }> {
    const { version, definition, paused } = await this.current(userId, appId);
    if (!Object.hasOwn(definition.types, type)) throw new NotFoundException(`"${definition.title}" has no type "${type}"`);
    return { header: { appId, app: definition.title, version, type, paused }, definition };
  }

  /** The user's App as its current version says. */
  async current(userId: string, appId: string): Promise<{ version: number; definition: AppDefinition; paused: string | null }> {
    const { app, version } = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId })) ?? {};
    if (!app || !version) throw new NotFoundException();
    return { version: version.version, definition: readAppSource(version.source), paused: app.pausedAt?.toISOString() ?? null };
  }

  async list(userId: string, appId: string, type: string, query: AppListQueryParsed): Promise<AppListView> {
    const { header, definition } = await this.header(userId, appId, type);
    const rows = await this.withTitles(userId, appId, definition, type, await this.rows(userId, appId, definition, type));
    const { read, sourced } = await this.sourcesRead(userId, appId, definition, Object.values(listPageOf(definition, type).sources), new Map([[type, rows]]));
    const listed = listOf(definition, type, rows, query, (from) => read.get(from) ?? [], (from) => sourced.get(from));
    const chart = listed.page.chart ? await this.chart(userId, listed.page.chart.history, rows, listed.page.title) : null;
    // M55: a ref filter's values are the entities of its type.
    const filters = await this.withRefValues(userId, appId, definition, listed.page.filters);
    return { ...header, ...listed, page: { ...listed.page, filters }, chart };
  }

  /** M65: the rows of the other types sources read; M66: of a use, the chosen App's (none until chosen). */
  async sourcesRead(
    userId: string,
    appId: string,
    definition: AppDefinition,
    sources: PageSource[],
    read: Map<string, ViewRow[]>,
  ): Promise<{ read: Map<string, ViewRow[]>; sourced: Map<string, SourceOf> }> {
    const sourced = new Map<string, SourceOf>();
    const used = sources.some((s) => !Object.hasOwn(definition.types, s.from)) ? await this.uses.chosen(userId, appId, definition) : new Map<string, ChosenUse>();
    for (const source of sources) {
      if (sourced.has(source.from)) continue;
      const use = used.get(source.from);
      if (Object.hasOwn(definition.types, source.from)) {
        sourced.set(source.from, { type: definition.types[source.from], title: listPageOf(definition, source.from).title });
        if (!read.has(source.from)) read.set(source.from, await this.withTitles(userId, appId, definition, source.from, await this.rows(userId, appId, definition, source.from)));
      } else if (use) {
        sourced.set(source.from, { type: use.type, title: use.title });
        read.set(source.from, await this.useRows(userId, use));
      }
    }
    return { read, sourced };
  }

  async rows(userId: string, appId: string, definition: AppDefinition, type: string): Promise<ViewRow[]> {
    const typeId = await this.typeIdOf(userId, appId, type);
    if (typeId === null) return [];
    const entities = await dataItems.list(this.prisma.client, { userId }, { typeId }, { order: "firstSeen", take: MAX_ROWS });
    return entities.map((e) => rowOf(e, definition.types[type]));
  }

  /** M74-T5b1: the id of an App's type, by its acronym; null: it has no such type (nothing of it is read). */
  async typeIdOf(userId: string, appId: string, type: string): Promise<string | null> {
    return (await appTypes.ids(this.prisma.client, { userId }, { kind: "app", id: appId })).tryType(type);
  }

  /** M66: a use's rows: the chosen App's entities of its type that are there, with only the declared fields. */
  async useRows(userId: string, use: ChosenUse): Promise<ViewRow[]> {
    const entities = await dataItems.list(this.prisma.client, { userId }, { typeId: use.typeId }, { removed: false, order: "firstSeen", take: MAX_ROWS });
    return entities.map((e) => {
      const row = rowOf(e, use.type);
      return { ...row, value: declaredOnly(row.value, use.fields) };
    });
  }

  /** M33 (M29-T8's, for an App): every key's values, the CHART_SERIES with the highest latest value, named by their entity. */
  async chart(userId: string, collection: string, rows: ViewRow[], title: string): Promise<ViewChart> {
    // M74-T6d2: by its acronym; one not made yet draws nothing (reading never makes it).
    const found = await collectionResources.byAcronym(this.prisma.client, { userId }, collection);
    const points = found
      ? await collectionResources.points.list(this.prisma.client, { userId }, found.collectionId, {
          orderBy: { at: "asc" },
          select: { key: true, at: true, value: true },
        })
      : [];
    const byKey = new Map<string, { at: string; value: number }[]>();
    for (const p of points) byKey.set(p.key, [...(byKey.get(p.key) ?? []), { at: p.at.toISOString(), value: p.value }]);
    const titles = new Map(rows.map((r) => [r.key, fieldOf(r, title)]));
    const series = [...byKey]
      .map(([key, values]) => {
        const name = titles.get(key);
        return { key, label: typeof name === "string" || typeof name === "number" ? String(name) : key, points: values };
      })
      .sort((a, b) => b.points.at(-1)!.value - a.points.at(-1)!.value);
    return { series: series.slice(0, CHART_SERIES), more: Math.max(0, series.length - CHART_SERIES) };
  }

  /** M55: a ref filter's values: the entities of its type, by key, named by their title; M66: of a use, the chosen App's. */
  async withRefValues(userId: string, appId: string, definition: AppDefinition, filters: PageFilter[]): Promise<PageFilter[]> {
    const uses = definition.uses ?? {};
    const used = filters.some((f) => f.ref && Object.hasOwn(uses, f.ref)) ? await this.uses.chosen(userId, appId, definition) : new Map<string, ChosenUse>();
    return Promise.all(
      filters.map(async (f) => {
        if (!f.ref) return f;
        if (Object.hasOwn(uses, f.ref)) {
          const use = used.get(f.ref);
          return { ...f, values: use ? choicesOf(await this.useRows(userId, use), use.title) : [] };
        }
        if (!Object.hasOwn(definition.types, f.ref)) return f;
        const rows = (await this.rows(userId, appId, definition, f.ref)).filter((r) => !r.removedAt);
        return { ...f, values: choicesOf(rows, listPageOf(definition, f.ref).title) };
      }),
    );
  }

  /**
   * M56: the rows with what their ref fields point at named: each by its title (a list of refs: theirs, in order).
   * One that points at nothing any more is left out (its key is shown).
   */
  async withTitles(userId: string, appId: string, definition: AppDefinition, type: string, rows: ViewRow[]): Promise<ViewRow[]> {
    const fields = Object.entries(definition.types[type].fields);
    const uses = definition.uses ?? {};
    const refs = fields.filter(([, f]) => isRefField(f) && f.to && (Object.hasOwn(definition.types, f.to) || Object.hasOwn(uses, f.to)));
    // M57: a credential field by the credential's name.
    const credentials = fields.filter(([, f]) => f.type === "credential").map(([name]) => name);
    if (refs.length === 0 && credentials.length === 0) return rows;
    const names =
      credentials.length > 0
        ? new Map(
            (await credentialResources.list(this.prisma.client, { userId }, { select: { credentialId: true, name: true } })).map((c) => [
              c.credentialId,
              c.name,
            ]),
          )
        : new Map<string, string>();
    const titles = new Map<string, Map<string, string>>();
    // M66: a ref to a use is named by the chosen App's entity (none until chosen: its key is shown).
    const used = refs.some(([, f]) => Object.hasOwn(uses, f.to!)) ? await this.uses.chosen(userId, appId, definition) : new Map<string, ChosenUse>();
    for (const to of new Set(refs.map(([, f]) => f.to!))) {
      if (Object.hasOwn(uses, to)) {
        const use = used.get(to);
        titles.set(to, new Map(use ? choicesOf(await this.useRows(userId, use), use.title).map((c) => [c.value, c.label]) : []));
        continue;
      }
      const title = listPageOf(definition, to).title;
      const theirs = await this.rows(userId, appId, definition, to);
      titles.set(to, new Map(theirs.filter((r) => !r.removedAt).map((r) => [r.key, text(fieldOf(r, title)) ?? r.key])));
    }
    return rows.map((row) => {
      const named: Record<string, string> = {};
      for (const [name, field] of refs) {
        const of = titles.get(field.to!)!;
        const value = fieldOf(row, name);
        const keys = Array.isArray(value) ? value.map((v) => text(v) ?? "") : [text(value) ?? ""];
        if (keys.length > 0 && keys.every((k) => of.has(k))) named[name] = keys.map((k) => of.get(k)!).join(", ");
      }
      for (const name of credentials) {
        const id = text(fieldOf(row, name));
        if (id) named[name] = names.get(id) ?? "A credential that is gone";
      }
      return Object.keys(named).length > 0 ? { ...row, titles: named } : row;
    });
  }
}
