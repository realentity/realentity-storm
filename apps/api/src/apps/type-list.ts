import { type DataItem } from "@realentity/storm-db";
import {
  actionApplies,
  isTextList,
  entityItem,
  entityValueAt,
  fieldOf,
  groupValue,
  listPageOf,
  withTextLists,
  isDayFilter,
  defaultTimeZone,
  distinctValues,
  filterMatches,
  filterValues,
  sourceItems,
  throughRef,
  LIST_FILTER_KINDS,
  controlOf,
  filterMatch,
  kindOfField,
  type SourceView,
  type AppDefinition,
  type AppListQueryParsed,
  type AppListView,
  type AppPageHeader,
  type AppUseChoiceView,
  type DataType,
  type EntityField,
  type EntityGroup,
  type PageSource,
  type ResolvedListPage,
  type ViewRow,
} from "@realentity/storm-shared";

/**
 * M68-T1: a type's items as a list shows them (filtered, searched, sorted, grouped with totals, paged), as plain
 * functions of the rows: no database and nothing of HTTP, so the App pages, the Data page and a later public API (asked
 * 2026-12-16) give the same answer for the same query. The rows are read by TypeItemsService.
 */

/** A list reads at most this many entities of its type, the newest first; filtered, sorted and grouped in memory. */
export const MAX_ROWS = 5000;

/** A list's query it can't answer (a filter it doesn't have, a day written wrongly): the caller's to fix (a 400). */
export class ListQueryRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ListQueryRefused";
  }
}

/** M65: what a page's source reads: its type (M66: a use's, narrowed to its fields) and the field that is its title. */
export interface SourceOf {
  type: DataType;
  title: string;
}

/**
 * M65: what a page's sources return: values in use (with counts, or days) or data items. `own`: the rows a source of
 * the page's own type counts, by the field it reads (a list's: what its other filters leave; a related list's: the ones
 * pointing at the data item).
 */
export function sourceViews(
  sources: Record<string, PageSource>,
  type: string,
  own: (field: string) => ViewRow[],
  rowsOf: (from: string) => ViewRow[],
  sourceOf: (from: string) => SourceOf | undefined,
  zone: string,
): Record<string, SourceView> {
  return Object.fromEntries(
    Object.entries(sources).map(([name, source]): [string, SourceView] => {
      const of = sourceOf(source.from);
      if ("distinct" in source) {
        if (!of) return [name, { kind: "values", field: source.distinct, values: [] }];
        const over = source.from === type ? own(source.distinct) : rowsOf(source.from).filter((r) => !r.removedAt);
        return [name, { kind: "values", field: source.distinct, values: distinctValues(of.type, source.distinct, source.by === "day", over, zone) }];
      }
      const items = of ? sourceItems(of.type, source, rowsOf(source.from).filter((r) => !r.removedAt), { title: of.title }) : [];
      return [name, { kind: "items", items }];
    }),
  );
}

/**
 * A type's rows as its list page shows them: the tab's, filtered, searched, sorted, in groups with totals, then paged;
 * M65: with what its sources return (`rowsOf`: a source's rows; `sourceOf`: its type, none for a use not chosen).
 * M68-T3: the rows hold what they read through a ref (`through`); `uses`: the chosen types of the uses it reaches.
 */
export function listOf(
  definition: AppDefinition,
  type: string,
  rows: ViewRow[],
  query: AppListQueryParsed,
  rowsOf: (from: string) => ViewRow[],
  sourceOf: (from: string) => SourceOf | undefined,
  uses: Record<string, DataType> = {},
): Omit<AppListView, keyof AppPageHeader | "chart"> {
  const resolved = listPageOf(definition, type, uses);
  const dataType = definition.types[type];
  // M68-T3: a field of the type, or the one a path reaches through a ref.
  const fieldAt = (path: string): EntityField | undefined => {
    const through = throughRef(definition, dataType, path, uses);
    return through ? through.target?.fields[through.field] : dataType?.fields[path];
  };
  // Days in the instance's time zone (TZ).
  const zone = defaultTimeZone();
  const counts = { current: rows.filter((r) => !r.removedAt).length, removed: rows.filter((r) => r.removedAt).length };
  const wanted = Object.entries(query.filter).map(([field, value]) => [field, filterValues(value)] as const);
  for (const [field, values] of wanted) {
    // M55: any ref field too: an entity's page lists what points at it. M76-T4: and any field a related list filters by
    // (never an encrypted one: only text is, and it has no control).
    const f = dataType?.fields[field];
    const filterable = f !== undefined && (LIST_FILTER_KINDS.includes(f.type) || (f.type === "text" && controlOf(f) === "select"));
    if (!filterable && !resolved.filters.some((p) => p.field === field)) throw new ListQueryRefused(`This page has no filter "${field}"`);
    if (filterMatch(kindOfField(dataType, field)) === "day" && values.some((v) => !isDayFilter(v)))
      throw new ListQueryRefused(`"${field}" is filtered by a day (2026-11-25) or a range (2026-11-01..2026-11-30)`);
  }
  const q = query.q?.toLowerCase();
  const inTab = rows.filter((row) => (query.tab === "removed") === (row.removedAt !== null));
  const searched = inTab.filter(
    (row) =>
      !q ||
      row.key.toLowerCase().includes(q) ||
      resolved.search.some((f) => (row.titles?.[f] ?? searchText(fieldOf(row, f)))?.toLowerCase().includes(q)),
  );
  // M65: each filter by its field's type; filters and search together (AND).
  const passes = (row: ViewRow, except?: string) =>
    wanted.every(([field, values]) => field === except || filterMatches(dataType, field, row, values, zone));
  const matching = searched.filter((row) => passes(row));
  const current = rows.filter((r) => !r.removedAt);
  // M65: a list's filter picks among the values in use.
  const page: ResolvedListPage = {
    ...resolved,
    filters: resolved.filters.map((f) =>
      f.match === "contains" && !f.ref ? { ...f, values: distinctValues(dataType, f.field, false, current, zone).map(({ value, label }) => ({ value, label })) } : f,
    ),
  };
  // On the page's own type, what the other filters and the search leave (a tag's count among the days picked).
  const sources = sourceViews(resolved.sources, type, (field) => searched.filter((row) => passes(row, field)), rowsOf, sourceOf, zone);
  matching.sort((a, b) => compare(fieldOf(a, page.sort.by), fieldOf(b, page.sort.by), page.sort.desc));

  let groups: EntityGroup[] | null = null;
  let shown = matching;
  if (page.group) {
    const { by, period } = page.group;
    const byField = fieldAt(by.field);
    if (byField && isTextList(byField)) {
      // M65-T8: a list field's groups: a row under each of its values (a task under each tag), one without under "No …".
      const spelling = listSpellings(byField, by.field, matching);
      const valuesOf = (row: ViewRow): (string | null)[] => {
        const values = [...new Set(listTexts(fieldOf(row, by.field)).map((v) => spelling(v)))];
        return values.length > 0 ? values : [null];
      };
      const placed = matching.flatMap((row) => valuesOf(row).map((group) => ({ ...row, group })));
      const order = groupOrder(byField, page, placed.map((r) => r.group));
      groups = order.map((value) => ({
        ...groupOf(
          page,
          value,
          placed.filter((row) => row.group === value),
        ),
        ...(value === null ? { label: `No ${by.label.toLowerCase()}` } : {}),
      }));
      placed.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
      shown = placed;
    } else {
      const valueOf = (row: ViewRow) => groupValue(fieldOf(row, by.field), period);
      const order = groupOrder(byField, page, matching.map(valueOf));
      groups = order.map((value) =>
        groupOf(
          page,
          value,
          matching.filter((row) => valueOf(row) === value),
        ),
      );
      // Rows by group, each group in the page's sort (a stable sort keeps it).
      matching.sort((a, b) => order.indexOf(valueOf(a)) - order.indexOf(valueOf(b)));
    }
  }
  return { page, rows: shown.slice(query.offset, query.offset + query.limit), total: shown.length, counts, groups, sources };
}

/** A ref's choices: the rows by key, named by their title (else the key), by name. */
export function choicesOf(rows: ViewRow[], title: string): AppUseChoiceView[] {
  return rows
    .filter((r) => !r.removedAt)
    .map((r) => ({ value: r.key, label: text(fieldOf(r, title)) ?? r.key }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** A list's values as text. */
function listTexts(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).map(text).filter((v): v is string => v !== null && v !== "");
}

/** M65-T8: a list of text matched without case (as caselessFields) groups its spellings as one: the first one seen names it. */
function listSpellings(list: EntityField, field: string, rows: ViewRow[]): (value: string) => string {
  if (list.caseSensitive === true) return (value) => value;
  const first = new Map<string, string>();
  for (const row of rows) for (const value of listTexts(fieldOf(row, field))) if (!first.has(value.toLowerCase())) first.set(value.toLowerCase(), value);
  return (value) => first.get(value.toLowerCase()) ?? value;
}

/** An entity as a row: what pipelines wrote, with the user's fields over it, and its stage. */
export function rowOf(entity: DataItem, type: DataType): ViewRow {
  return {
    key: entity.key,
    value: withTextLists(
      type,
      entityItem(entity.value, entity.mine, type.stages ? { field: type.stages.field, value: entity.stage ?? type.stages.initial } : undefined),
    ),
    marks: {},
    firstSeenAt: entity.firstSeenAt.toISOString(),
    lastSeenAt: entity.lastSeenAt.toISOString(),
    removedAt: entity.removedAt?.toISOString() ?? null,
  };
}

/**
 * Groups in order: an enum's values as written, yes before no, months and years newest first, anything else
 * alphabetically; entities without a value last.
 */
function groupOrder(field: EntityField | undefined, page: ResolvedListPage, values: (string | null)[]): (string | null)[] {
  const distinct = [...new Set(values)];
  const rank = (value: string): number => {
    if (field?.type === "enum") return field.values?.indexOf(value) ?? 0;
    if (field?.type === "yesno") return value === "Yes" ? 0 : 1;
    return 0;
  };
  const newestFirst = page.group!.period !== null;
  return distinct.sort((a, b) => {
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    return rank(a) - rank(b) || (newestFirst ? b.localeCompare(a) : a.localeCompare(b, "en", { numeric: true }));
  });
}

function groupOf(page: ResolvedListPage, value: string | null, rows: ViewRow[]): EntityGroup {
  const totals = page.group!.totals.map((total) => {
    const sums: Record<string, number> = {};
    const counted = total.when ? rows.filter((row) => actionApplies({ when: total.when }, row.value, entityValueAt)) : rows;
    for (const row of counted) {
      const amount = fieldOf(row, total.field);
      if (typeof amount !== "number") continue;
      const currency = total.currency ? (text(fieldOf(row, total.currency)) ?? "") : "";
      sums[currency] = Math.round(((sums[currency] ?? 0) + amount) * 100) / 100;
    }
    return { field: total.field, sums };
  });
  return { value, label: value ?? "—", count: rows.length, totals };
}

/** M55: a ref holding the key; M56: a list of refs holding it. */
export function pointsAt(value: unknown, key: string): boolean {
  return Array.isArray(value) ? value.some((v) => text(v) === key) : text(value) === key;
}

/** A value as filters and search compare it: text, numbers and yes/no as text. */
/** M65: what search looks in: a value as text, a list's values (a memo's tags) one after another. */
function searchText(value: unknown): string | null {
  if (!Array.isArray(value)) return text(value);
  const texts = value.map(text).filter((v): v is string => v !== null);
  return texts.length > 0 ? texts.join("\n") : null;
}

export function text(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

/** Numbers as numbers, the rest as text; a missing value last either way. */
export function compare(a: unknown, b: unknown, desc: boolean): number {
  const missing = (v: unknown) => v === undefined || v === null || v === "";
  if (missing(a) || missing(b)) return missing(a) === missing(b) ? 0 : missing(a) ? 1 : -1;
  const result =
    typeof a === "number" && typeof b === "number" ? a - b : (text(a) ?? JSON.stringify(a)).localeCompare(text(b) ?? JSON.stringify(b));
  return desc ? -result : result;
}

