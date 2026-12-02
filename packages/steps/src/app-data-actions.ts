import {
  asFileRef,
  canonicalJson,
  deleteAt,
  entityValueAt,
  FILE_KINDS,
  fieldValue,
  holdsSealed,
  isMineField,
  isRefField,
  setAt,
  type DataAction,
  type DataType,
  type EntityField,
  type FileRef,
} from "@realentity/storm-shared";

/** An entity as stored, as far as a data action changes it. */
export interface ActedItem {
  value: Record<string, unknown>;
  mine: Record<string, unknown>;
  stage: string | null;
  stageDates: Record<string, string>;
}

/** What a data action does to one entity: null when nothing; `values`: how many of its places held what it deletes. */
export type Acted = { next: ActedItem; values: number } | null;

/**
 * M72-T7e: one entity as a data action leaves it (deleteItems deletes it whole, so it isn't here). A field's values go
 * from what pipelines wrote and from what the user set; a field defined inside it stays (`address` goes,
 * `address.city` stays). Stage data: the stage and every date. A move: the stage, and its date only when it has none.
 */
export function actOn(action: Exclude<DataAction, { kind: "deleteItems" | "copyField" }>, type: DataType, item: ActedItem, now: Date): Acted {
  switch (action.kind) {
    case "deleteField": {
      const inner = Object.keys(type.fields).filter((name) => name.startsWith(`${action.field}.`));
      const value = withoutField(item.value, action.field, inner);
      const mine = { ...item.mine };
      delete mine[action.field];
      const values = Number(!same(value, item.value)) + Number(!same(mine, item.mine));
      return values === 0 ? null : { next: { ...item, value, mine }, values };
    }
    case "deleteStages":
      if (item.stage === null && Object.keys(item.stageDates).length === 0) return null;
      return { next: { ...item, stage: null, stageDates: {} }, values: 1 };
    case "moveStage":
      if (item.stage !== action.from) return null;
      return { next: { ...item, stage: action.to, stageDates: { ...item.stageDates, [action.to]: item.stageDates[action.to] ?? now.toISOString() } }, values: 1 };
  }
}

function withoutField(value: Record<string, unknown>, field: string, inner: string[]): Record<string, unknown> {
  const next = structuredClone(value);
  const kept = inner.map((name) => [name, entityValueAt(next, name)] as const).filter(([, v]) => v !== undefined);
  deleteAt(next, field);
  for (const [name, v] of kept) setAt(next, name, v);
  return next;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * M72-T7e: why a field can't be copied to another, before any item is looked at; null when it can. Both are the
 * type's, neither its key nor its stage, and one isn't inside the other. An encrypted one can't be opened to copy it.
 * A ref goes only to a ref pointing at the same type, a credential only to one for the same host, a file only to a
 * file field and an image to either: each way round.
 */
export function copyProblem(type: DataType, from: string, to: string): string | null {
  const source = Object.hasOwn(type.fields, from) ? type.fields[from] : undefined;
  const target = Object.hasOwn(type.fields, to) ? type.fields[to] : undefined;
  if (!source) return `${from} isn't one of its fields`;
  if (!target) return `${to} isn't one of its fields: add it to the App, and save it, first`;
  if (from === to) return "Choose another field to copy it to";
  for (const name of [from, to]) {
    if (name === type.key) return `${name} is the key: it isn't copied, nor copied to`;
    if (name === type.stages?.field) return `${name} is the stage: it isn't copied, nor copied to`;
  }
  if (from.startsWith(`${to}.`) || to.startsWith(`${from}.`)) return `One is inside the other: ${from}, ${to}`;
  return kindsProblem(source, target, from);
}

/** What a field's kind lets it be copied to. */
function kindsProblem(source: EntityField, target: EntityField, from: string): string | null {
  if (source.encrypted) return `${from} is encrypted: Storm can't open its values to copy them`;
  if (isRefField(source) || isRefField(target)) {
    if (!(isRefField(source) && isRefField(target) && source.to === target.to)) return `A ref is copied only to one pointing at the same type`;
  }
  if (source.type === "credential" || target.type === "credential") {
    if (!(source.type === "credential" && target.type === "credential" && source.for === target.for)) return `A credential is copied only to one for the same host`;
  }
  if (isFile(source) || isFile(target)) {
    if (!(isFile(source) && isFile(target))) return `A file is copied only to a file or an image field`;
    if (source.type === "file" && target.type === "image") return `A file isn't copied to an image field (an image is copied to a file field)`;
  }
  return null;
}

function isFile(field: EntityField): boolean {
  return FILE_KINDS.includes(field.type);
}

/** Where an entity holds a value: what pipelines wrote, or what the user set. */
export type Place = "value" | "mine";

/** One value a copy puts at the target, in one place; `file`: the source's file, for the caller to copy and put there. */
export interface Placed {
  place: Place;
  value: unknown;
  file: FileRef | null;
}

/** What a copy does to one entity: null when its source is empty; `skip` and why, when it can't be copied whole. */
export type Copied = { next: ActedItem; copies: Placed[] } | { skip: string } | null;

/**
 * M72-T7e: one entity with a field copied to another (copyProblem first). What pipelines wrote and what the user set
 * go each to the same place, as they are: a value the user emptied stays emptied there, over the pipelines' copy. When
 * only the user sets the target, the value shown (the user's over the pipelines') is theirs there. Each is read as
 * data.save and the forms read it, and only if read back it is the source's value: a copy never keeps only part of a
 * value. Skipped when the target has a value in either place, or something is in the way of it.
 */
export function copyOn(type: DataType, from: string, to: string, item: ActedItem): Copied {
  const onlyMine = isMineField(type, to);
  const sources: [Place, unknown][] = onlyMine
    ? [["mine", shownAt(item, from)]]
    : [
        ["value", entityValueAt(item.value, from)],
        ["mine", item.mine[from]],
      ];
  if (sources.every(([, value]) => empty(value))) return null;
  if (!empty(item.mine[to]) || !empty(entityValueAt(item.value, to))) return { skip: `${to} has a value already` };
  const inTheWay = onlyMine ? null : inTheWayOf(item.value, to);
  if (inTheWay) return { skip: `${inTheWay} has a value where ${to} goes` };
  const next = { ...item, value: structuredClone(item.value), mine: { ...item.mine } };
  const copies: Placed[] = [];
  for (const [place, value] of sources) {
    if (empty(value)) continue;
    if (holdsSealed(value)) return { skip: `${from} is an encrypted value` };
    const copy = copied(type.fields[from], type.fields[to], from, to, value);
    if ("skip" in copy) return copy;
    if (place === "mine") next.mine[to] = copy.value;
    else setAt(next.value, to, copy.value);
    copies.push({ place, ...copy });
  }
  if (!onlyMine && Object.hasOwn(item.mine, from) && empty(item.mine[from])) next.mine[to] = item.mine[from];
  return { next, copies };
}

/** No value: nothing, "" or an empty list, as a save's check of the data has it. */
function empty(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** What holds a value where a nested field would go (`address` as text, for `address.city`); null when nothing. */
function inTheWayOf(value: Record<string, unknown>, to: string): string | null {
  const segments = to.split(".");
  for (let i = 1; i < segments.length; i++) {
    const at = segments.slice(0, i).join(".");
    const held = entityValueAt(value, at);
    if (held !== undefined && held !== null && (typeof held !== "object" || Array.isArray(held))) return at;
  }
  return null;
}

/** The source's value as the target takes it, whole, or why it can't be. */
function copied(source: EntityField, target: EntityField, from: string, to: string, value: unknown): { value: unknown; file: FileRef | null } | { skip: string } {
  if (isFile(target)) {
    const file = asFileRef(value);
    return file ? { value: file, file } : { skip: `${from} isn't a stored file` };
  }
  const read = fieldValue(target, value);
  if (!read.ok) return { skip: `${from} ${read.problem}, as ${to} reads it` };
  const back = fieldValue(source, read.value);
  if (!back.ok || !same(back.value, value)) return { skip: `${from} would be cut short or changed in ${to}` };
  return { value: read.value, file: null };
}

/** A field's value as the entity shows it: the user's, else what pipelines wrote. */
function shownAt(item: ActedItem, name: string): unknown {
  return Object.hasOwn(item.mine, name) ? item.mine[name] : entityValueAt(item.value, name);
}

/** What an action is about, as its history says it. */
export function actionTarget(action: DataAction): string {
  switch (action.kind) {
    case "deleteField":
      return `${action.type}.${action.field}`;
    case "deleteItems":
      return action.type;
    case "deleteStages":
      return `${action.type} stages`;
    case "moveStage":
      return `${action.type}: ${action.from ?? "no stage"} → ${action.to}`;
    case "copyField":
      return `${action.type}.${action.from} → ${action.to}`;
  }
}
