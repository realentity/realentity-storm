import { isDeepStrictEqual } from "node:util";

/**
 * M72-T7e: what a save of an App and its data actions may do to its data, worked out a second time from what they are
 * documented to do, one item after another. On purpose it uses none of the code it checks: not `dataIssues`, `actOn`
 * or `copyOn`, nor the shared helpers for values and paths. It knows only the kinds and values `random-apps.ts` makes.
 */

export type Json = Record<string, unknown>;

export interface FieldSpec {
  type:
    | "text"
    | "longtext"
    | "number"
    | "money"
    | "date"
    | "datetime"
    | "yesno"
    | "enum"
    | "email"
    | "url"
    | "list"
    | "ref"
    | "file"
    | "image"
    | "credential";
  required?: boolean;
  mine?: boolean;
  encrypted?: boolean;
  values?: string[];
  of?: "text" | "ref";
  to?: string;
  for?: string;
  currency?: string;
  match?: string;
  when?: Record<string, unknown>;
}

export interface TypeSpec {
  key: string;
  title?: string;
  mine?: boolean;
  stages?: { field: string; initial: string; states: string[]; moves: { from: string; to: string[] }[] };
  fields: Record<string, FieldSpec>;
}

export interface AppSpec {
  name: string;
  types: Record<string, TypeSpec>;
}

export interface ItemRow {
  dataEntityId: string;
  type: string;
  key: string;
  value: Json;
  mine: Json;
  stage: string | null;
  stageDates: Record<string, string>;
}

export interface FileRow {
  appFileId: string;
  type: string;
  field: string;
  key: string | null;
  /** Whether its file is on the disk. */
  onDisk: boolean;
}

export type Action =
  | { kind: "deleteField"; type: string; field: string }
  | { kind: "deleteItems"; type: string }
  | { kind: "deleteStages"; type: string }
  | { kind: "moveStage"; type: string; from: string | null; to: string }
  | { kind: "copyField"; type: string; from: string; to: string };

/** Put where text is sealed for its item: what it has to open to. */
export class Sealed {
  constructor(readonly text: string) {}
}

/** Put where an item gets a copy of its file: a new file, with the same content, its own. */
export class FileCopy {
  constructor(readonly of: string) {}
}

/** Put in `stageDates` where the time of the action is expected. */
export const ACTED_AT = "the time of the action";

/** The same JSON, whatever the order of its keys, and whatever made its objects. */
export const same = (a: unknown, b: unknown) => isDeepStrictEqual(canonical(a), canonical(b));
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? Array.from(value, canonical)
    : value && typeof value === "object" && !(value instanceof Date)
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, canonical(v)]),
        )
      : value;
export const plain = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
export const isSealedValue = (value: unknown) => plain(value) && plain(value.$sealed);
const isFileKind = (field: FieldSpec | undefined) => field?.type === "file" || field?.type === "image";
const isRef = (field: FieldSpec) => field.type === "ref" || (field.type === "list" && field.of === "ref");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** No value: nothing, "" or an empty list. */
export const isEmpty = (value: unknown) =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

/** A value at a dotted path; undefined where something that isn't an object is on the way. */
export function read(value: Json, path: string): unknown {
  let at: unknown = value;
  for (const name of path.split(".")) at = plain(at) && Object.hasOwn(at, name) ? at[name] : undefined;
  return at;
}

function put(value: Json, path: string, next: unknown): void {
  const names = path.split(".");
  const last = names.pop()!;
  let at = value;
  for (const name of names) {
    if (!plain(at[name])) at[name] = {};
    at = at[name] as Json;
  }
  at[last] = next;
}

/** Only the value at the path: what holds it stays. */
function take(value: Json, path: string): void {
  const names = path.split(".");
  const last = names.pop()!;
  const holder = names.length === 0 ? value : read(value, names.join("."));
  if (plain(holder)) delete holder[last];
}

/** What holds something other than an object where a nested field goes. */
function blocked(value: Json, path: string): boolean {
  const names = path.split(".");
  for (let i = 1; i < names.length; i++) {
    const at = read(value, names.slice(0, i).join("."));
    if (at !== undefined && at !== null && !plain(at)) return true;
  }
  return false;
}

/** The fields a type's items hold: not its stage's, which its stages say. */
const fieldsOf = (type: TypeSpec) => Object.entries(type.fields).filter(([name]) => name !== type.stages?.field);

/** A field only the user sets: every field of a type of theirs, but its stage. */
const onlyMine = (type: TypeSpec, name: string) => name !== type.stages?.field && (type.mine === true || type.fields[name]?.mine === true);

/** A value as a field reads it, as data.save and the forms do; undefined when it can't. */
export function converted(value: unknown, field: FieldSpec): { value: unknown } | undefined {
  if (isSealedValue(value)) return field.encrypted ? { value } : undefined;
  const text = typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : undefined;
  const ok = (v: unknown) => ({ value: v });
  switch (field.type) {
    case "text":
    case "longtext": {
      if (text === undefined) return undefined;
      const max = field.type === "text" ? 1000 : 50_000;
      if (field.encrypted && text.length > max) return undefined;
      return ok(text.slice(0, max));
    }
    case "number":
    case "money":
      if (typeof value === "number") return ok(value);
      return text !== undefined && /^-?\d+(\.\d+)?$/.test(text) ? ok(Number(text)) : undefined;
    case "date":
    case "datetime":
      if (text === undefined || !/^\d{4}-\d{2}-\d{2}/.test(text) || Number.isNaN(Date.parse(text))) return undefined;
      return ok(field.type === "date" ? text.slice(0, 10) : new Date(text).toISOString());
    case "url":
      return text !== undefined && /^https:\/\/[a-z.]+\/\w*$/.test(text) ? ok(text) : undefined;
    case "email":
      return text !== undefined && /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(text) ? ok(text.toLowerCase()) : undefined;
    case "yesno":
      if (typeof value === "boolean") return ok(value);
      if (text !== undefined && /^(true|yes|1)$/i.test(text)) return ok(true);
      return text !== undefined && /^(false|no|0)$/i.test(text) ? ok(false) : undefined;
    case "enum":
      return text !== undefined && (field.values ?? []).includes(text) ? ok(text) : undefined;
    case "credential":
      return text !== undefined && UUID.test(text) ? ok(text.toLowerCase()) : undefined;
    case "ref":
      return text ? ok(text.slice(0, 1000)) : undefined;
    case "file":
    case "image":
      return plain(value) &&
        typeof value.id === "string" &&
        typeof value.name === "string" &&
        (field.type === "file" || String(value.mime).startsWith("image/"))
        ? ok(value)
        : undefined;
    case "list": {
      const entries = field.of === "text" && typeof value === "string" ? [value] : Array.isArray(value) ? value : undefined;
      if (!entries) return undefined;
      if (field.of === undefined) return ok(entries);
      if (!entries.every((e) => typeof e === "string" || typeof e === "number")) return undefined;
      const texts = entries.map((e) => String(e).trim());
      if (field.of === "ref" && texts.includes("")) return undefined;
      const seen = new Set<string>();
      return ok(
        texts.filter(
          (t) => t !== "" && !seen.has(field.of === "ref" ? t : t.toLowerCase()) && seen.add(field.of === "ref" ? t : t.toLowerCase()),
        ),
      );
    }
  }
}

/** Whether a field keeps a value, and what it means there: sealed only in an encrypted one, and pointing where it did. */
function fits(field: FieldSpec, value: unknown): boolean {
  if (Boolean(field.encrypted) !== isSealedValue(value)) return false;
  return converted(value, field) !== undefined;
}

/** The same meaning, besides fitting: what a ref points at, a credential's host, a sum's currency. */
function meansTheSame(was: FieldSpec, now: FieldSpec): boolean {
  return was.to === now.to && was.for === now.for && was.currency === now.currency && isRef(was) === isRef(now);
}

/**
 * After a save that was taken: what was lost, said a line each; none: nothing. No item lost its type, nor a value its
 * field; what fitted its field fits it still, meaning the same; what no field named before fits the field that names it
 * now; an item's stage, or the first one it counts as in, is one of the type's still.
 */
export function lostBy(before: AppSpec, after: AppSpec, items: ItemRow[]): string[] {
  const lost: string[] = [];
  for (const item of items) {
    const [was, now] = [before.types[item.type] as TypeSpec | undefined, after.types[item.type] as TypeSpec | undefined];
    const at = `${item.type} ${item.key}`;
    if (!now) {
      if (was) lost.push(`${at}: lost its type`);
      continue;
    }
    const key = read(item.value, now.key);
    if ((typeof key !== "string" && typeof key !== "number") || String(key) !== item.key) lost.push(`${at}: its key isn't ${now.key}`);
    const places = (name: string) =>
      [read(item.value, name), Object.hasOwn(item.mine, name) ? item.mine[name] : undefined].filter((v) => !isEmpty(v));
    const old = new Map(was ? fieldsOf(was) : []);
    const fresh = new Map(fieldsOf(now));
    for (const [name, field] of old) {
      const next = fresh.get(name);
      for (const value of places(name)) {
        if (!next) lost.push(`${at}: ${name} lost its field`);
        else if (fits(field, value) && !(fits(next, value) && meansTheSame(field, next))) lost.push(`${at}: ${name} no longer fits`);
      }
    }
    for (const [name, field] of fresh) {
      if (old.has(name)) continue;
      for (const value of places(name)) if (!fits(field, value)) lost.push(`${at}: ${name} doesn't fit a field that names it now`);
    }
    if (item.stage !== null && !now.stages?.states.includes(item.stage)) lost.push(`${at}: its stage ${item.stage} isn't one any more`);
    if (item.stage === null && was?.stages && now.stages && was.stages.initial !== now.stages.initial)
      lost.push(`${at}: it counts as in another stage`);
    if (now.stages && was?.stages?.field !== now.stages.field && places(now.stages.field).length > 0)
      lost.push(`${at}: the stage is shown over a value`);
  }
  return lost;
}

/** Why an action is refused before any item is looked at; null: it isn't. */
export function refusedOutright(app: AppSpec, action: Action): string | null {
  const type = Object.hasOwn(app.types, action.type) ? app.types[action.type] : undefined;
  if (!type) return "no such type";
  switch (action.kind) {
    case "deleteField":
      return action.field === type.key || action.field === type.stages?.field ? "the key or the stage" : null;
    case "deleteItems":
      return null;
    case "deleteStages":
      return type.stages ? null : "no stages";
    case "moveStage": {
      const states = type.stages?.states ?? [];
      if (!type.stages || !states.includes(action.to) || (action.from !== null && !states.includes(action.from))) return "no such stage";
      return action.from === action.to ? "the same stage" : null;
    }
    case "copyField": {
      const [from, to] = [type.fields[action.from] as FieldSpec | undefined, type.fields[action.to] as FieldSpec | undefined];
      if (!from || !to || action.from === action.to) return "no such field, or the same";
      if ([action.from, action.to].some((name) => name === type.key || name === type.stages?.field)) return "the key or the stage";
      if (action.from.startsWith(`${action.to}.`) || action.to.startsWith(`${action.from}.`)) return "one inside the other";
      if (from.encrypted) return "an encrypted source";
      if ((isRef(from) || isRef(to)) && !(isRef(from) && isRef(to) && from.to === to.to)) return "refs to another type";
      if ((from.type === "credential" || to.type === "credential") && !(from.type === to.type && from.for === to.for))
        return "credentials for another host";
      if ((isFileKind(from) || isFileKind(to)) && !(isFileKind(from) && isFileKind(to) && !(from.type === "file" && to.type === "image")))
        return "files to another kind";
      return null;
    }
  }
}

export interface Done {
  items: ItemRow[];
  files: FileRow[];
  counts: { items: number; values: number; files: number; skipped: number };
  skipped: string[];
}

/**
 * What an action that isn't refused does to an App's items and file rows: the whole of them after it. A deleted
 * value's file goes once nothing in its item names it; a type's items go with every file of theirs.
 */
export function done(app: AppSpec, action: Action, items: ItemRow[], files: FileRow[]): Done {
  const type = app.types[action.type];
  const counts = { items: 0, values: 0, files: 0, skipped: 0 };
  const skipped: string[] = [];
  if (action.kind === "deleteItems") {
    const gone = files.filter((f) => f.type === action.type && f.key !== null);
    counts.items = items.filter((i) => i.type === action.type).length;
    counts.files = gone.length;
    return { items: items.filter((i) => i.type !== action.type), files: files.filter((f) => !gone.includes(f)), counts, skipped };
  }
  const out: ItemRow[] = [];
  let left = files;
  for (const old of items) {
    if (old.type !== action.type) {
      out.push(old);
      continue;
    }
    const item = structuredClone(old);
    let values = 0;
    switch (action.kind) {
      case "deleteField": {
        const inner = Object.keys(type.fields).filter((name) => name.startsWith(`${action.field}.`));
        const kept = inner.map((name) => [name, read(item.value, name)] as const).filter(([, v]) => v !== undefined);
        take(item.value, action.field);
        for (const [name, v] of kept) put(item.value, name, v);
        if (Object.hasOwn(item.mine, action.field)) delete item.mine[action.field];
        values = Number(!same(item.value, old.value)) + Number(!same(item.mine, old.mine));
        break;
      }
      case "deleteStages":
        values = Number(item.stage !== null || Object.keys(item.stageDates).length > 0);
        [item.stage, item.stageDates] = [null, {}];
        break;
      case "moveStage":
        if (item.stage === action.from) {
          values = 1;
          item.stage = action.to;
          item.stageDates[action.to] ??= ACTED_AT;
        }
        break;
      case "copyField": {
        const copy = copyInto(
          type,
          action.from,
          action.to,
          item,
          files.filter((f) => f.type === action.type && f.key === item.key),
        );
        if (copy === null) break;
        if (typeof copy === "string") {
          counts.skipped++;
          skipped.push(`${item.key}: ${copy}`);
          break;
        }
        values = copy.values;
        counts.files += copy.files;
        break;
      }
    }
    if (values > 0) {
      counts.items++;
      counts.values += values;
      if (action.kind !== "copyField") {
        const named = idsIn(item.value, item.mine);
        const gone = left.filter((f) => f.type === action.type && f.key === item.key && !named.has(f.appFileId));
        counts.files += gone.length;
        left = left.filter((f) => !gone.includes(f));
      }
    }
    out.push(values > 0 ? item : old);
  }
  return { items: out, files: left, counts, skipped };
}

/**
 * A field copied to another in one item: what pipelines wrote and what the user set, each to its place, or to a field
 * only the user sets the value shown; each whole, or the item is skipped (why, as a string); null: nothing to copy.
 */
function copyInto(
  type: TypeSpec,
  from: string,
  to: string,
  item: ItemRow,
  own: FileRow[],
): { values: number; files: number } | string | null {
  const [source, target] = [type.fields[from], type.fields[to]];
  // As a page shows it: what the user set, when there is anything of theirs, else what pipelines wrote.
  const shown = Object.hasOwn(item.mine, from) ? item.mine[from] : read(item.value, from);
  const sources: ["value" | "mine", unknown][] = onlyMine(type, to)
    ? [["mine", shown]]
    : [
        ["value", read(item.value, from)],
        ["mine", item.mine[from]],
      ];
  if (sources.every(([, v]) => isEmpty(v))) return null;
  if (!isEmpty(item.mine[to]) || !isEmpty(read(item.value, to))) return "has a value";
  if (!onlyMine(type, to) && blocked(item.value, to)) return "in the way";
  const copies: ["value" | "mine", unknown][] = [];
  let files = 0;
  for (const [place, value] of sources) {
    if (isEmpty(value)) continue;
    if (isSealedValue(value)) return "encrypted";
    if (isFileKind(target)) {
      const id = plain(value) && typeof value.id === "string" ? value.id : undefined;
      const row = own.find((f) => f.appFileId === id);
      if (!row || converted(value, target) === undefined) return "not its own file";
      if (!row.onDisk) return "gone from the disk";
      copies.push([place, new FileCopy(row.appFileId)]);
      files++;
      continue;
    }
    const there = converted(value, target);
    const back = there && converted(there.value, source);
    if (!there || !back || !same(back.value, value)) return "doesn't fit";
    copies.push([place, target.encrypted && typeof there.value === "string" ? new Sealed(there.value) : there.value]);
  }
  for (const [place, value] of copies) {
    if (place === "mine") item.mine[to] = value;
    else put(item.value, to, value);
  }
  // What the user emptied stays emptied: the target shows what the source does.
  if (!onlyMine(type, to) && Object.hasOwn(item.mine, from) && isEmpty(item.mine[from])) item.mine[to] = item.mine[from];
  return { values: copies.length, files };
}

/** The ids of the files an item's values name, wherever they are in them. */
function idsIn(...held: unknown[]): Set<string> {
  const ids = new Set<string>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(collect);
    else if (plain(value)) {
      if (typeof value.id === "string") ids.add(value.id);
      Object.values(value).forEach(collect);
    }
  };
  held.forEach(collect);
  return ids;
}
