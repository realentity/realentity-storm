import {
  apps as appResources,
  collections as collectionResources,
  dataItems,
} from "@realentity/storm-db";
import {
  actionApplies,
  checkAppSource,
  PREVIEW_ROWS,
  sampleRows,
  entityValueAt,
  isMineField,
  movesFrom,
  fieldOf,
  isRefField,
  listPageOf,
  readAppSource,
  reportOf,
  reportPageOf,
  reportPagesOf,
  viewPageOf,
  defaultTimeZone,
  sourceItems,
  selectSourceOf,
  type SourceView,
  type AppDefinition,
  type AppUseChoiceView,
  type AppEntityView,
  type AppReportView,
  type AppMenuItem,
  type AppMenuPage,
  type AppPreviewRequest,
  type AppPreviewView,
  type DataType,
  type PageRelated,
  type ViewRow,
  SYSTEM_APP_KEYS,
  SYSTEM_APPS,
} from "@realentity/storm-shared";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { nothingOn, pipelinesByApp } from "./app-pipelines";
import { AppUsesService } from "./app-uses.service";
import { TypeItemsService } from "./type-items.service";
import { choicesOf, listOf, MAX_ROWS, pointsAt, rowOf, sourceViews, text, type SourceOf } from "./type-list";

/**
 * An App's pages (M31): a list per type (filters, search, groups with totals) and an entity's own page, as the App's
 * `pages` say or by default from its fields. Every value is shown as text by the web app.
 */
@Injectable()
export class AppPagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly uses: AppUsesService,
    private readonly items: TypeItemsService,
  ) {}

  /**
   * Every App for the launcher, by name (M77-T2b: Storm's own among them, each opening its own page): its lists that go in the menu (its types in the order they are written), then
   * its reports, whether anything of it runs by itself, and how many of its pipelines' proposals wait for a decision.
   */
  async menu(userId: string): Promise<AppMenuItem[]> {
    const saved = await appResources.listCurrent(this.prisma.client, { userId }, { orderBy: { name: "asc" } });
    const pipelines = await pipelinesByApp(this.prisma.client, userId);
    const waiting = await this.prisma.client.proposal.findMany({
      where: { userId, status: "PENDING_REVIEW" },
      select: { run: { select: { pipelineVersion: { select: { pipelineId: true } } } } },
    });
    const pendingOf = (own: readonly { pipelineId: string }[]) => {
      const ids = new Set(own.map((p) => p.pipelineId));
      return waiting.filter((w) => ids.has(w.run.pipelineVersion.pipelineId)).length;
    };
    // M77-T2b: Storm's own, opening their own pages.
    const system: AppMenuItem[] = [];
    for (const key of SYSTEM_APP_KEYS) {
      const app = await appResources.system(this.prisma.client, { userId }, key);
      const own = pipelines.get(app.appId) ?? [];
      const { title, description, icon, page } = SYSTEM_APPS[key];
      system.push({ appId: app.appId, name: title, icon, description, pages: [], nothingOn: nothingOn(own), pending: pendingOf(own), pinned: app.pinned, opens: page });
    }
    const users = saved.flatMap(({ app, version }) => {
      const definition = readAppSource(version.source);
      const own = pipelines.get(app.appId) ?? [];
      const page = (kind: AppMenuPage["kind"], p: { type: string; label: string; icon: AppMenuPage["icon"] }): AppMenuPage => ({
        kind,
        type: p.type,
        label: p.label,
        icon: p.icon,
      });
      return [
        {
          appId: app.appId,
          name: definition.title,
          icon: definition.icon,
          description: definition.description ?? null,
          pages: [
            ...Object.keys(definition.types)
              .map((type) => listPageOf(definition, type))
              .filter((p) => p.menu)
              .map((p) => page("list", p)),
            ...reportPagesOf(definition).map((p) => page("report", p)),
          ],
          nothingOn: nothingOn(own),
          pending: pendingOf(own),
          pinned: app.pinned,
          opens: null,
        },
      ];
    });
    return [...users, ...system].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Pins an App to the sidebar, or takes it off. */
  async pin(userId: string, appId: string, pinned: boolean): Promise<void> {
    const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId });
    if (!app) throw new NotFoundException("No such App");
    await appResources.update(this.prisma.client, { userId }, { kind: "app", id: app.appId }, { pinned });
  }

  /** A type's report over the last `days` ("all": all time; left out: its first period), of its entities as its list reads them. */
  async report(userId: string, appId: string, type: string, picked: number | "all" | undefined): Promise<AppReportView> {
    const { header, definition } = await this.items.header(userId, appId, type);
    const page = reportPageOf(definition, type);
    if (!page) throw new NotFoundException(`"${definition.title}" has no report of ${type}`);
    const days = picked === "all" ? null : (picked ?? page.periods[0]);
    const typeId = await this.items.typeIdOf(userId, appId, type);
    const entities = typeId === null ? [] : await dataItems.list(this.prisma.client, { userId }, { typeId }, { order: "firstSeen", take: MAX_ROWS });
    const rows = await this.items.withTitles(
      userId,
      appId,
      definition,
      type,
      entities.map((e) => rowOf(e, definition.types[type])),
    );
    const report = reportOf(
      page,
      rows.map((row, i) => ({ row, stageDates: entities[i].stageDates })),
      days,
    );
    return { ...header, page, days, ...report };
  }

  /** M76-T4: a related list's sources, its own type's over the ones pointing at the page's data item. */
  private async relatedSources(userId: string, appId: string, definition: AppDefinition, related: PageRelated, key: string): Promise<Record<string, SourceView>> {
    const sources = Object.values(related.sources);
    if (sources.length === 0) return {};
    const rows = await this.items.withTitles(userId, appId, definition, related.type, await this.items.rows(userId, appId, definition, related.type));
    const pointing = rows.filter((r) => !r.removedAt && pointsAt(fieldOf(r, related.by), key));
    const { read, sourced } = await this.items.sourcesRead(userId, appId, definition, sources, new Map([[related.type, rows]]));
    return sourceViews(related.sources, related.type, () => pointing, (from) => read.get(from) ?? [], (from) => sourced.get(from), defaultTimeZone());
  }

  /**
   * M37-T2: a page of a draft App with the App's entities of the type (when the draft still has it by that name), else
   * with a few made up from its fields; and the first row's own page. Nothing is saved; a chart isn't drawn.
   */
  async preview(userId: string, request: AppPreviewRequest): Promise<AppPreviewView> {
    const { definition, errors } = checkAppSource(request.source);
    if (!definition) throw new BadRequestException(errors[0]?.message ?? "The App has problems");
    if (!Object.hasOwn(definition.types, request.type)) throw new NotFoundException(`"${definition.title}" has no type "${request.type}"`);
    let rows: ViewRow[] = [];
    let uses: Record<string, DataType> = {};
    let version = 0;
    if (request.appId) {
      const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: request.appId });
      if (!app) throw new NotFoundException();
      rows = (await this.items.rows(userId, app.appId, definition, request.type)).filter((r) => !r.removedAt);
      // M68-T4: with what its columns read through a ref, as the list will show them.
      ({ rows, uses } = await this.items.withThrough(userId, app.appId, definition, request.type, rows));
      version = (await appResources.versions.count(this.prisma.client, { userId }, { appId: app.appId })) + 1;
    }
    const sample = rows.length === 0;
    if (sample) rows = sampleRows(request.type, definition.types[request.type]);
    const listed = listOf(
      definition,
      request.type,
      rows,
      { tab: "current", filter: {}, offset: 0, limit: PREVIEW_ROWS, format: "json" },
      (from) => (from === request.type ? rows : []),
      (from) => (Object.hasOwn(definition.types, from) ? { type: definition.types[from], title: listPageOf(definition, from).title } : undefined),
      uses,
    );
    const first = listed.rows[0];
    return {
      list: { appId: request.appId ?? "", app: definition.title, version, type: request.type, paused: null, ...listed, chart: null },
      view: first ? { page: viewPageOf(definition, request.type), row: first } : null,
      sample,
    };
  }

  /** M66: a ref's choices through a use: the chosen App's entities, by key, named by their title; none until chosen. */
  async useChoices(userId: string, appId: string, name: string): Promise<AppUseChoiceView[]> {
    const { definition } = await this.items.current(userId, appId);
    if (!definition.uses || !Object.hasOwn(definition.uses, name)) throw new NotFoundException(`"${definition.title}" has no use "${name}"`);
    const use = (await this.uses.chosen(userId, appId, definition)).get(name);
    return use ? choicesOf(await this.items.useRows(userId, use), use.title) : [];
  }

  /**
   * M76-T3: a select's choices on a form: its source's data items (of the App's type or a use's chosen App, none until
   * chosen), narrowed by its `where` and, with the field's `match`, by the form's value of that field; in its `sort`, else
   * by label; each by the value it holds (a ref: the key; a text: its `value`, default the key), named by its `display`.
   */
  async fieldChoices(userId: string, appId: string, typeName: string, fieldName: string, matching: string | undefined): Promise<AppUseChoiceView[]> {
    const { definition } = await this.items.current(userId, appId);
    const field = Object.hasOwn(definition.types, typeName) ? definition.types[typeName].fields[fieldName] : undefined;
    const select = field ? selectSourceOf(field) : null;
    if (!field || !select?.from) throw new NotFoundException(`"${definition.title}" has no select "${fieldName}" on "${typeName}"`);
    const from = select.from;
    let of: SourceOf | undefined;
    let rows: ViewRow[] = [];
    if (Object.hasOwn(definition.types, from)) {
      of = { type: definition.types[from], title: listPageOf(definition, from).title };
      rows = await this.items.withTitles(userId, appId, definition, from, await this.items.rows(userId, appId, definition, from));
    } else {
      const use = (await this.uses.chosen(userId, appId, definition)).get(from);
      if (use) {
        of = { type: use.type, title: use.title };
        rows = await this.items.useRows(userId, use);
      }
    }
    if (!of) return [];
    // M56: only the ones whose field of the match's name is the form's (none until it is set).
    if (field.match !== undefined) {
      if (!matching) return [];
      rows = rows.filter((r) => text(fieldOf(r, field.match!)) === matching);
    }
    const items = sourceItems(of.type, { ...select, from, ...(select.value ? { id: select.value } : {}) }, rows.filter((r) => !r.removedAt), { title: of.title });
    const seen = new Set<string>();
    const choices = items.filter((i) => !seen.has(i.id) && seen.add(i.id)).map((i) => ({ value: i.id, label: i.label }));
    return select.sort ? choices : choices.sort((a, b) => a.label.localeCompare(b.label));
  }

  async entity(userId: string, appId: string, type: string, key: string): Promise<AppEntityView> {
    const { header, definition } = await this.items.header(userId, appId, type);
    const typeId = await this.items.typeIdOf(userId, appId, type);
    const entity = typeId === null ? null : await dataItems.tryGet(this.prisma.client, { userId }, { typeId, key });
    if (!entity) throw new NotFoundException();
    const viewed = viewPageOf(definition, type);
    // M55: the related lists' ref filters, filled in like a list's.
    const page = {
      ...viewed,
      related: await Promise.all(
        viewed.related.map(async (r) => ({ ...r, filters: await this.items.withRefValues(userId, appId, definition, r.filters) })),
      ),
    };
    const list = listPageOf(definition, type);
    // M74-T6d2: the collection by its acronym; one not made yet has no values (reading never makes it).
    const collection = page.history ? await collectionResources.byAcronym(this.prisma.client, { userId }, page.history.collection) : null;
    const history = page.history
      ? collection
        ? (
            await collectionResources.points.list(this.prisma.client, { userId }, collection.collectionId, {
              where: { key },
              orderBy: { at: "asc" },
              select: { at: true, value: true },
            })
          ).map((p) => ({ at: p.at.toISOString(), value: p.value }))
        : []
      : null;
    const dataType = definition.types[type];
    const [row] = await this.items.withTitles(userId, appId, definition, type, [rowOf(entity, dataType)]);
    const stages = dataType.stages;
    const current = stages ? (entity.stage ?? stages.initial) : null;
    return {
      ...header,
      list: { label: list.label, title: list.title },
      page,
      row,
      history,
      stage: stages
        ? { value: current, moves: movesFrom(stages, current!, "me"), dates: entity.stageDates }
        : null,
      mine: entity.mine,
      written: writtenUnder(dataType, page.form, entity.value, entity.mine),
      actions: page.actions.flatMap((action, i) => (actionApplies(action, row.value, entityValueAt) ? [i] : [])),
      referencedBy: await this.referencedBy(userId, appId, definition, type, key),
      relatedSources: await Promise.all(page.related.map((r) => this.relatedSources(userId, appId, definition, r, key))),
    };
  }

  /** M55: the entities of each type that point at this one (a ref field of theirs holding its key), counted. */
  async referencedBy(
    userId: string,
    appId: string,
    definition: AppDefinition,
    type: string,
    key: string,
  ): Promise<{ type: string; label: string; count: number }[]> {
    const found: { type: string; label: string; count: number }[] = [];
    for (const [name, other] of Object.entries(definition.types)) {
      const fields = Object.entries(other.fields)
        .filter(([, f]) => isRefField(f) && f.to === type)
        .map(([f]) => f);
      if (fields.length === 0) continue;
      const rows = await this.items.rows(userId, appId, definition, name);
      const count = rows.filter((r) => !r.removedAt && fields.some((f) => pointsAt(fieldOf(r, f), key))).length;
      if (count > 0) found.push({ type: name, label: listPageOf(definition, name).label, count });
    }
    return found;
  }
}

/** M45: what pipelines wrote under each form field the user set, when pipelines may write it and wrote something. */
function writtenUnder(type: DataType, form: { field: string }[], value: unknown, mine: unknown): Record<string, unknown> {
  const set = (mine ?? {}) as Record<string, unknown>;
  const written = (value ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    form.flatMap(({ field }) => {
      if (!(field in set) || isMineField(type, field)) return [];
      const under = entityValueAt(written, field);
      return under === undefined || under === null ? [] : [[field, under]];
    }),
  );
}
