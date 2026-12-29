import { z } from "zod";
import {
  addedByHand,
  addFieldNames,
  caselessFields,
  controlOf,
  filterEntry,
  formFieldNames,
  isRefField,
  isTextList,
  movesFrom,
  NOT_THROUGH_KINDS,
  type AppDefinition,
  type CardSize,
  type DataType,
  type EntityActionDef,
  type EntityField,
  type FieldControlName,
  type FieldKind,
  type FilterControl,
  type FormPage,
  filterControlsOf,
  type ListPage,
  type PageSource,
  selectSourceOf,
  throughRef,
  type Stages,
  type ViewPage,
} from "./app";
import { filterMatch, kindOfField, type FilterValue, type SourceView } from "./app-sources";
import { titleFromAcronym } from "./storm-signature";
import { type ViewChart, type ViewFormat, type ViewIcon, type ViewRow } from "./view";

/**
 * An App's pages (M31) as the web app draws them: every type has a list and a view, as its App's `pages` say or by
 * default from its fields. A field's format comes from its kind.
 */

const FORMAT: Record<FieldKind, ViewFormat> = {
  text: "text",
  longtext: "text",
  number: "number",
  money: "money",
  date: "date",
  datetime: "datetime",
  url: "link",
  email: "text",
  yesno: "yesno",
  enum: "badge",
  list: "text",
  file: "file",
  image: "image",
  ref: "text",
  credential: "text",
};

export interface PageColumn {
  field: string;
  label: string;
  as: ViewFormat;
  /** money: the field holding its currency. */
  currency?: string;
  /** M76: read as chips: a list of text whose control is `chips`, or that has `values` (default: as its format says). */
  control?: "chips";
  /** A date shown with a badge when it is near (M33). */
  due?: { days: number; unless?: Record<string, string | boolean | string[]> };
  /** M74-T4b2: the stage's field: each state's title, shown for it. */
  titles?: Record<string, string>;
}

/** A group's total (M33: only of the entities as `when` says). */
export interface PageTotal extends PageColumn {
  when?: Record<string, string | boolean | string[]>;
}

export interface PageFilter {
  field: string;
  label: string;
  /** The values to pick from: an enum's, or yes and no; M55: a ref's, the entities of its type (the api fills them). */
  values: { value: string; label: string }[];
  /** M55: a ref's: the type its values are entities of. */
  ref?: string;
  /** M65: how it matches: equals (enum, yes/no, ref), contains (a list's values), on a day or in a range (a date). */
  match: "equals" | "contains" | "day";
  /** M65: how it is picked: a dropdown (a date's: a date input) by default, or as the page's `controls` say. */
  control: FilterControl;
  /** M65: several values picked, any of them matching. */
  multiple: boolean;
  /** M65: the page's source its choices (a calendar's marked days) come from; null: its own `values`. */
  source: string | null;
  /** M65: a list of text that isn't caseSensitive: "Home" is "home" (the spelling shown is the first seen). */
  caseless: boolean;
}

/** A field on a form (M32): its input from its kind. */
export interface FormField {
  field: string;
  label: string;
  kind: FieldKind;
  values?: string[];
  required: boolean;
  /** M52: an encrypted field: the form never shows its value, only that one is set, and sends one only when typed. */
  encrypted?: boolean;
  /** M55: a ref (M56: or a list of refs): the type whose entities it is picked from. */
  ref?: string;
  /** M66: `ref` is a use, another App's type: its choices are the chosen App's (GET /apps/:appId/uses/:name/choices). */
  use?: true;
  /** M57: a credential: the host it is for, its choices the credentials allowed there. */
  for?: string;
  /** M56: picked among the ones whose field of this name is the form's (an Entry's path, of its project). */
  match?: string;
  /** M56: on the form only while its other fields have these values; required only then. */
  when?: Record<string, string | boolean | string[]>;
  /** M55: a line under its input. */
  help?: string;
  /** M76: its field's control, when not its kind's default. */
  control?: FieldControlName;
}

/** M55: the entities pointing at an entity, on its page: by their ref field `by`. */
export interface PageRelated {
  type: string;
  by: string;
  label: string;
  columns: PageColumn[];
  /** M76-T4: drawn by their fields' controls, as a list's. */
  filters: PageFilter[];
  /** M76-T4: what its filters read (values in use, days, data items), over the ones pointing at the page's data item. */
  sources: Record<string, PageSource>;
  title: string;
  /** The form that adds one there (its `by` set to this entity); null: not added there. */
  create: FormField[] | null;
  /** M56: its Add buttons, each with the fields it sets on that form (an Add of `add: true` sets none). */
  adds: { label: string; set: Record<string, string> }[];
  /**
   * M56: rows in groups by this field: an enum's values, or a ref's entities (of `ref`; the ones whose `match` is the
   * page's entity when it is `by`), each group with its Add.
   */
  group: {
    field: string;
    label: string;
    values: string[] | null;
    ref: string | null;
    match: string | null;
    /** M74-T4b2: by the stage: each state's title. */
    titles?: Record<string, string>;
  } | null;
}

/** A type's stage (M32), for its pages. */
export interface PageStages {
  field: string;
  label: string;
  states: string[];
  /** M74-T4b2: each state's title, what people read: its stage's `titles`, else made from its acronym. */
  titles: Record<string, string>;
}

export interface ResolvedListPage {
  type: string;
  /** M74-T4c: the type's title, what people read for it ("New Bill", "Delete this Bill?"); `type` is its acronym. */
  typeTitle: string;
  /** A type of mine (M32): pipelines never write it. */
  mine: boolean;
  /** The form that adds one by hand (M32: a type of mine's; M45: a list with `add`); null: added only by pipelines. */
  create: FormField[] | null;
  actions: { label: string; run: string; confirm?: string }[];
  label: string;
  icon: ViewIcon;
  menu: boolean;
  /** The field that names an entity, and the one that is its address (the first url field). */
  title: string;
  link: string | null;
  columns: PageColumn[];
  filters: PageFilter[];
  search: string[];
  /** M65: the page's sources; M76: made by Storm from its filters' fields. The list view carries what they return. */
  sources: Record<string, PageSource>;
  sort: { by: string; desc: boolean };
  group: { by: PageColumn; period: "month" | "year" | null; totals: PageTotal[] } | null;
  removed: boolean;
  /** Each row's stage moves of mine (M33): from a state, where to. */
  moves: { field: string; to: Record<string, string[]>; titles: Record<string, string> } | null;
  chart: { history: string; label: string; stepped: boolean } | null;
  /** Row 51: drawn as cards of this size; null: as a table. */
  cards: { size: CardSize } | null;
}

export interface ResolvedViewPage {
  type: string;
  /** M74-T4c: the type's title, what people read for it ("New Bill", "Delete this Bill?"); `type` is its acronym. */
  typeTitle: string;
  mine: boolean;
  /** M45: deleted by hand (a type of mine, or one added by hand). */
  remove: boolean;
  stages: PageStages | null;
  /** The fields on its form (M45: any but the key and the stage); empty: none to edit. */
  form: FormField[];
  actions: EntityActionDef[];
  title: string;
  link: string | null;
  sections: { title: string | null; fields: PageColumn[] }[];
  history: { collection: string; label: string; stepped: boolean } | null;
  related: PageRelated[];
}

/** M74-T4b2: a type's title, what people read: its `title`, else made from its acronym ("job_offer": "Job offer"). */
export function typeTitle(type: Pick<DataType, "title">, acronym: string): string {
  return type.title ?? titleFromAcronym(acronym);
}

/** M74-T4b2: each state's title: its stage's `titles`, else made from its acronym ("in_review": "In review"). */
export function stateTitles(stages: Pick<Stages, "states" | "titles">): Record<string, string> {
  return Object.fromEntries(stages.states.map((state) => [state, stages.titles?.[state] ?? titleFromAcronym(state)]));
}

/** "salary_currency" → "Salary currency"; @firstSeen → "First seen". */
export function fieldLabel(type: DataType, field: string): string {
  if (field === "@firstSeen") return "First seen";
  if (field === "@lastSeen") return "Last seen";
  const label = type.fields[field]?.label;
  if (label) return label;
  return titleFromAcronym(field.split(".").at(-1)!);
}

/** M76: a field read as chips: its control says so, or a list of fixed values (several picked). */
function readsChips(field: EntityField | undefined): boolean {
  return field !== undefined && (controlOf(field) === "chips" || (field.type === "list" && field.values !== undefined));
}

/** A field as a page shows it: its label, its format, its control (M75-T2: the mapper's preview too). */
export function fieldColumn(type: DataType, field: string, label?: string): PageColumn {
  const kind = field.startsWith("@") ? "datetime" : (type.fields[field]?.type ?? "text");
  const currency = type.fields[field]?.currency;
  return {
    field,
    label: label ?? fieldLabel(type, field),
    as: field.startsWith("@") ? "date" : FORMAT[kind],
    ...(currency ? { currency } : {}),
    // M76: as its field's control reads it, wherever it is shown.
    ...(readsChips(type.fields[field]) ? { control: "chips" as const } : {}),
    ...(type.stages?.field === field ? { titles: stateTitles(type.stages) } : {}),
  };
}

/**
 * M68-T3: a list's column: a field of its type, or one step through a ref ("merchant.email"), formatted as the field it
 * reaches (a use's once the api gives its chosen type in `uses`; until then as text) and named "Merchant › Email".
 */
export function listColumn(app: AppDefinition, type: DataType, path: string, label?: string, uses: Record<string, DataType> = {}): PageColumn {
  const through = throughRef(app, type, path, uses);
  if (!through) return fieldColumn(type, path, label);
  const { ref, field, target } = through;
  const theirs: PageColumn = target ? fieldColumn(target, field) : { field, label: titleFromAcronym(field), as: FORMAT.text };
  return {
    ...theirs,
    field: path,
    label: label ?? `${fieldLabel(type, ref)} › ${theirs.label}`,
    // Its currency is the same data item's.
    ...(theirs.currency ? { currency: `${ref}.${theirs.currency}` } : {}),
  };
}

/**
 * M68-T4: what a list may show through a ref, as the designer offers it: each ref's target's fields (a use's: its
 * declared ones, their kind the chosen App's), but those the check refuses. `kind`: the field's, when the App has it.
 */
export function throughFields(app: AppDefinition, typeName: string): { field: string; label: string; kind?: FieldKind }[] {
  const type = app.types[typeName];
  return Object.entries(type.fields).flatMap(([ref, f]) => {
    if (f.type !== "ref" || !f.to) return [];
    const target = Object.hasOwn(app.types, f.to) ? app.types[f.to] : undefined;
    const use = app.uses && Object.hasOwn(app.uses, f.to) ? app.uses[f.to] : undefined;
    const names = target
      ? Object.entries(target.fields)
          .filter(([, t]) => !t.encrypted && !NOT_THROUGH_KINDS.includes(t.type))
          .map(([name]) => name)
      : (use?.fields.filter((name) => !name.includes(".")) ?? []);
    return names.map((name) => {
      const field = `${ref}.${name}`;
      return { field, label: listColumn(app, type, field).label, ...(target ? { kind: target.fields[name].type } : {}) };
    });
  });
}

/** M68-T3: the paths a list reads through a ref: its columns' (and their currencies'), its sort's and its groups'. */
export function throughPaths(app: AppDefinition, typeName: string, page: ResolvedListPage): string[] {
  const type = app.types[typeName];
  const paths = [...page.columns.flatMap((c) => [c.field, c.currency ?? ""]), page.sort.by, page.group?.by.field ?? ""];
  return [...new Set(paths)].filter((path) => throughRef(app, type, path) !== null);
}

/** A type's name and address fields: its title (else its key), and its first url field. */
function naming(type: DataType): { title: string; link: string | null } {
  return { title: type.titleField ?? type.key, link: Object.entries(type.fields).find(([, f]) => f.type === "url")?.[0] ?? null };
}

/**
 * The type's list: as written, or by default its title, then its required fields, then the others that fit a row
 * (not long text, lists or currency codes), six at most; enum and yes/no fields as filters; text fields (M65: and
 * lists of text) searched;
 * newest first.
 */
export function listPageOf(app: AppDefinition, typeName: string, uses: Record<string, DataType> = {}): ResolvedListPage {
  const type = app.types[typeName];
  const page = app.pages.find((p): p is ListPage => "list" in p && p.list === typeName);
  const { title, link } = naming(type);
  const entries = Object.entries(type.fields);
  const currencies = new Set(entries.flatMap(([, f]) => (f.currency ? [f.currency] : [])));
  const fits = ([name, f]: [string, (typeof entries)[number][1]]) =>
    f.type !== "longtext" && f.type !== "list" && !currencies.has(name) && f.type !== "url" && !f.encrypted;
  const defaultColumns = [
    ...new Set([title, ...entries.filter(([, f]) => f.required).map(([n]) => n), ...entries.filter(fits).map(([n]) => n)]),
  ]
    .filter((name) => name === title || fits([name, type.fields[name]]))
    .slice(0, 6);
  const columns = page?.columns
    ? page.columns.map((c) =>
        typeof c === "string"
          ? listColumn(app, type, c, undefined, uses)
          : { ...listColumn(app, type, c.field, c.label, uses), ...(c.due ? { due: c.due } : {}) },
      )
    : defaultColumns.map((name) => fieldColumn(type, name));
  const filterEntries = page?.filters
    ? page.filters.map(filterEntry)
    : entries
        .filter(([, f]) => f.type === "enum" || f.type === "yesno")
        .map(([field]) => ({ field }))
        .slice(0, 4);
  // M76: each filter drawn by its field's control; the sources it reads (values with counts, days, data items) Storm's.
  const sources: Record<string, PageSource> = {};
  const filters = filterEntries.map((entry, i) => pageFilter(type, typeName, entry, `filter${i}`, sources));
  const sort = page?.sort ?? "-@firstSeen";
  const menu = page?.menu;
  return {
    type: typeName,
    typeTitle: typeTitle(type, typeName),
    mine: type.mine,
    create: addedByHand(app, typeName) ? formFields(app, type, addFieldNames(type, app.pages.find((p): p is FormPage => "form" in p && p.form === typeName))) : null,
    actions: page?.actions ?? [],
    label: (menu && menu.label) || typeTitle(type, typeName),
    icon: (menu && menu.icon) || app.icon,
    menu: menu !== false,
    title,
    link,
    columns,
    filters,
    sources,
    search:
      page?.search ??
      entries.filter(([, f]) => (f.type === "text" || f.type === "longtext" || f.type === "enum" || isTextList(f)) && !f.encrypted).map(([n]) => n),
    sort: { by: sort.replace(/^-/, ""), desc: sort.startsWith("-") },
    group: page?.group
      ? {
          by: listColumn(app, type, page.group.by, undefined, uses),
          period: page.group.period ?? null,
          totals: page.group.totals.map((t): PageTotal => (typeof t === "string" ? fieldColumn(type, t) : { ...fieldColumn(type, t.field, t.label), ...(t.when ? { when: t.when } : {}) })),
        }
      : null,
    removed: page?.removed ?? false,
    chart: page?.chart ? { history: page.chart.history, label: page.chart.label ?? "Over time", stepped: page.chart.stepped } : null,
    cards: page?.layout === "cards" ? { size: "medium" } : typeof page?.layout === "object" ? { size: page.layout.cards.size } : null,
    moves:
      page?.moves && type.stages
        ? {
            field: type.stages.field,
            to: Object.fromEntries(type.stages.states.map((from) => [from, movesFrom(type.stages!, from, "me")])),
            titles: stateTitles(type.stages),
          }
        : null,
  };
}

/**
 * A filter's values: an enum's, yes and no; M55: a ref's are its type's entities, filled in by the api; M65: a list's
 * are the values in use (the api), a date has none (a day or a range is picked). M76: drawn by its field's control:
 * buttons (an enum's, a switch's yes and no), chips of a list's values with counts (several picked), a calendar of the
 * days that have one, a dropdown of a select's data items; else its kind's default. A source it reads is added under
 * `name`.
 */
function pageFilter(
  type: DataType,
  typeName: string,
  { field, control: asked }: { field: string; control?: "date" | "calendar" },
  name: string,
  sources: Record<string, PageSource>,
): PageFilter {
  const f = type.fields[field];
  const kind = kindOfField(type, field);
  const match = filterMatch(kind);
  const own = f ? controlOf(f) : null;
  const read = (source: PageSource) => ((sources[name] = source), name);
  const select = f ? selectSourceOf(f) : null;
  let drawn: Pick<PageFilter, "control" | "multiple" | "source"> = { control: filterControlsOf(kind)[0], multiple: false, source: null };
  if (asked === "calendar" || own === "calendar") drawn = { control: "calendar", multiple: false, source: read({ from: typeName, distinct: field, by: "day" }) };
  else if (f?.type === "list" && f.values) drawn = { control: "chips", multiple: true, source: null };
  else if (own === "buttons" || own === "switch") drawn = { control: "buttons", multiple: false, source: null };
  else if (own === "chips") drawn = { control: "chips", multiple: true, source: read({ from: typeName, distinct: field }) };
  else if (select?.from) {
    const { value, ...rest } = select;
    drawn = { control: "dropdown", multiple: false, source: read({ ...rest, from: select.from, ...(value ? { id: value } : {}) }) };
  }
  const caseless = caselessFields(type).has(field);
  let values: { value: string; label: string }[] = [];
  // M74-T4b2: the stage's states by their titles; an enum's other values are data, shown as they are.
  const titles = type.stages?.field === field ? stateTitles(type.stages) : {};
  if (f?.type === "enum" || (f?.type === "list" && f.values)) values = (f.values ?? []).map((value) => ({ value, label: titles[value] ?? value }));
  else if (kind === "yesno")
    values = [
      { value: "true", label: "Yes" },
      { value: "false", label: "No" },
    ];
  return { field, label: fieldLabel(type, field), values, match, ...drawn, caseless, ...(f?.type === "ref" && f.to ? { ref: f.to } : {}) };
}

/** M55: what points at the type's entities, as its view page lists them. */
function relatedOf(app: AppDefinition, page: ViewPage | undefined): PageRelated[] {
  return (page?.related ?? []).map((related) => {
    const type = app.types[related.type];
    const sources: Record<string, PageSource> = {};
    const list = listPageOf(app, related.type);
    const form = app.pages.find((p): p is FormPage => "form" in p && p.form === related.type);
    return {
      type: related.type,
      by: related.by,
      label: related.label ?? list.label,
      columns: related.columns ? related.columns.map((c) => fieldColumn(type, c)) : list.columns.filter((c) => c.field !== related.by),
      // M76-T4: by their fields' controls, as a list's.
      filters: (related.filters ?? []).map((f, i) => pageFilter(type, related.type, { field: f }, `filter${i}`, sources)),
      sources,
      title: list.title,
      create: related.add ? formFields(app, type, addFieldNames(type, form)) : null,
      adds: Array.isArray(related.add)
        ? related.add.map((a) => ({ label: a.label, set: Object.fromEntries(Object.entries(a.set).map(([k, v]) => [k, String(v)])) }))
        : related.add
          ? [{ label: "Add", set: {} }]
          : [],
      group: related.group ? relatedGroup(type, related.group, related.by) : null,
    };
  });
}

/** M56: a related list's groups: an enum's values, or a ref's entities, the page's own when it matches by `by`. */
function relatedGroup(type: DataType, field: string, by: string): PageRelated["group"] {
  const f = type.fields[field];
  return {
    field,
    label: fieldLabel(type, field),
    values: f?.type === "enum" ? (f.values ?? []) : null,
    ref: f?.type === "ref" ? (f.to ?? null) : null,
    match: f?.type === "ref" && f.match === by ? by : null,
    ...(type.stages?.field === field ? { titles: stateTitles(type.stages) } : {}),
  };
}

/** The type's own page: as written, or every field in the order they are written. */
export function viewPageOf(app: AppDefinition, typeName: string): ResolvedViewPage {
  const type = app.types[typeName];
  const page = app.pages.find((p): p is ViewPage => "view" in p && p.view === typeName);
  const sections = page?.sections
    ? page.sections.map((s) => ({ title: s.title, fields: s.fields.map((f) => fieldColumn(type, f)) }))
    : [{ title: null, fields: (page?.fields ?? Object.keys(type.fields)).map((f) => fieldColumn(type, f)) }];
  const form = app.pages.find((p): p is FormPage => "form" in p && p.form === typeName);
  return {
    type: typeName,
    typeTitle: typeTitle(type, typeName),
    mine: type.mine,
    remove: addedByHand(app, typeName),
    stages: type.stages
      ? { field: type.stages.field, label: fieldLabel(type, type.stages.field), states: type.stages.states, titles: stateTitles(type.stages) }
      : null,
    form: formFields(app, type, formFieldNames(type, form)),
    actions: page?.actions ?? [],
    ...naming(type),
    sections,
    history: page?.history
      ? { collection: page.history.collection, label: page.history.label ?? "History", stepped: page.history.stepped }
      : null,
    related: relatedOf(app, page),
  };
}

function formFields(app: AppDefinition, type: DataType, names: string[]): FormField[] {
  const uses = app.uses ?? {};
  return names
    .filter((name) => type.stages?.field !== name)
    .map((name) => {
      const field = type.fields[name];
      return {
        field: name,
        label: fieldLabel(type, name),
        kind: field.type,
        required: field.required,
        ...(field.values ? { values: field.values } : {}),
        ...(field.encrypted ? { encrypted: true } : {}),
        ...(isRefField(field) && field.to ? { ref: field.to } : {}),
        ...(isRefField(field) && field.to && Object.hasOwn(uses, field.to) ? { use: true as const } : {}),
        ...(field.match ? { match: field.match } : {}),
        ...(field.for ? { for: field.for } : {}),
        ...(field.when ? { when: field.when } : {}),
        ...(field.help ? { help: field.help } : {}),
        ...(controlOf(field) ? { control: controlOf(field)! } : {}),
      };
    });
}

/** Does an entity have the values a `when` asks for (a button's, a total's, a due date's `unless`)? */
export function actionApplies(
  action: { when?: Record<string, string | boolean | string[]> },
  item: Record<string, unknown>,
  valueAt: (item: Record<string, unknown>, path: string) => unknown,
): boolean {
  return Object.entries(action.when ?? {}).every(([field, wanted]) => {
    const value = valueAt(item, field);
    return Array.isArray(wanted) ? wanted.includes(String(value)) : value === wanted || String(value) === String(wanted);
  });
}

// --- the api (M31) ---

/** One of an App's list or report pages: a tab in its header. */
export interface AppMenuPage {
  kind: "list" | "report";
  type: string;
  label: string;
  icon: ViewIcon;
}

/** An installed App on the launcher: its tile, and its pages as tabs once it is open. */
export interface AppMenuItem {
  appId: string;
  name: string;
  icon: ViewIcon;
  description: string | null;
  /** Its lists in the menu (those hidden from it left out), then its reports; maybe none. */
  pages: AppMenuPage[];
  /** None of the App's pipelines that run on their own is on: the tile marks it. */
  nothingOn: boolean;
  /** Proposals of its pipelines waiting for the user's decision. */
  pending: number;
  /** Pinned to the sidebar by the user. */
  pinned: boolean;
  /** M77-T2b: one of Storm's own Apps opens its own page (`/topics`); null: the user's, which opens its first page. */
  opens: string | null;
}

export const PinAppRequestSchema = z.object({ pinned: z.boolean() }).strict();
export type PinAppRequest = z.infer<typeof PinAppRequestSchema>;

export const AppListQuerySchema = z
  .object({
    tab: z.enum(["current", "removed"]).default("current"),
    q: z.string().trim().max(200).optional(),
    /**
     * Filters as JSON: { "status": "applied", "favorite": "true" }; M65: several values, any of them ({ "tags": ["home",
     * "work"] }); a date's day or range ({ "due": "2026-11-01..2026-11-30" }).
     */
    filter: z
      .string()
      .max(4000)
      .optional()
      .transform((text, ctx): Record<string, FilterValue> => {
        if (!text) return {};
        try {
          const parsed = z.record(z.string(), z.union([z.string().max(200), z.array(z.string().max(200)).max(20)])).parse(JSON.parse(text));
          return parsed;
        } catch {
          ctx.addIssue({ code: "custom", message: 'filters as JSON, e.g. {"status":"applied"}' });
          return z.NEVER;
        }
      }),
    offset: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    /** M68-T4: csv: every row the tab, search and filters give (up to the list's 5000), not a page of them. */
    format: z.enum(["json", "csv"]).default("json"),
  })
  .strict();
/** As the web app sends it: offset and limit as numbers (the schema reads them from the query string). */
export type AppListQuery = Omit<z.input<typeof AppListQuerySchema>, "offset" | "limit" | "format"> & { offset?: number; limit?: number; format?: "json" | "csv" };
export type AppListQueryParsed = z.output<typeof AppListQuerySchema>;

export interface AppPageHeader {
  appId: string;
  app: string;
  version: number;
  type: string;
  /** M72-T7e: since when the App is paused: its data can't be changed here; null while it runs. */
  paused: string | null;
}

export interface EntityGroup {
  /** The group's value as text ("applied", "2026-11", "Yes"); null: without one. */
  value: string | null;
  label: string;
  count: number;
  /** Per total, in the page's order: its sum per currency ("" without one). */
  totals: { field: string; sums: Record<string, number> }[];
}

export interface AppListView extends AppPageHeader {
  page: ResolvedListPage;
  /** Entities as rows (fields of mine over what pipelines wrote), in groups when the page has them, then paged. */
  rows: ViewRow[];
  total: number;
  counts: { current: number; removed: number };
  /** Every group of the matching rows (not only this page's). */
  groups: EntityGroup[] | null;
  /** The list's chart (M33): a series per key, the highest latest values; null without `chart`. */
  chart: ViewChart | null;
  /** M65: what the page's sources return, by name. */
  sources: Record<string, SourceView>;
}

export interface AppEntityView extends AppPageHeader {
  list: { label: string; title: string };
  page: ResolvedViewPage;
  row: ViewRow;
  history: { at: string; value: number }[] | null;
  /** M32: its stage, where the user may move it, and when it first reached each state. */
  stage: { value: string | null; moves: string[]; dates: Record<string, string> } | null;
  /** Fields as the user set them on the form; they stay over what pipelines write. */
  mine: Record<string, unknown>;
  /** M45: for a form field the user set that pipelines write too, what the pipelines wrote (Reset brings it back). */
  written: Record<string, unknown>;
  /** The indexes of the view's buttons that apply to it now (`when`). */
  actions: number[];
  /** M55: what points at it, per type: deleting it asks first, naming them. */
  referencedBy: { type: string; label: string; count: number }[];
  /** M76-T4: what each related list's sources return (as `page.related`, in order), by name. */
  relatedSources: Record<string, SourceView>[];
}

/** M32: fields of mine on an entity's form; null or "" clears one. A type of mine: any field, the key too on creation. */
export const EntityValuesRequestSchema = z.object({ values: z.record(z.string(), z.unknown()) }).strict();
export type EntityValuesRequest = z.infer<typeof EntityValuesRequestSchema>;

export const MoveStageRequestSchema = z.object({ to: z.string().trim().min(1).max(40) }).strict();
export type MoveStageRequest = z.infer<typeof MoveStageRequestSchema>;

export const PageActionRequestSchema = z.object({ key: z.string().min(1).max(2000).optional() }).strict();
export type PageActionRequest = z.infer<typeof PageActionRequestSchema>;

/** The group an entity is in: its value as text, a date's month or year. */
export function groupValue(value: unknown, period: "month" | "year" | null): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  const text = typeof value === "string" ? value : typeof value === "number" ? String(value) : JSON.stringify(value);
  if (period === "month") return /^\d{4}-\d{2}/.test(text) ? text.slice(0, 7) : null;
  if (period === "year") return /^\d{4}/.test(text) ? text.slice(0, 4) : null;
  return text;
}
