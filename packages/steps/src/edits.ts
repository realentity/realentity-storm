import { isSeq, parseDocument, type Document } from "yaml";

/**
 * M72-T4: an edit of a part (an App, a pipeline) at one named place, as the builder's edit_part sends it:
 * - `set`: a place that is there gets a new value (a change);
 * - `add`: a place that isn't there yet, a new key of a map, or a new element at the end of a list (or after one of
 *   its elements, `after`);
 * - `remove`: a place that is there, gone.
 * Each edit is one add, change or remove, so the guards classify it directly, and nothing else in the part changes.
 */
export interface PartEdit {
  op: "set" | "add" | "remove";
  /** The place, by name: `types.Receipt.fields.vat`, `steps.fetch.with.sinceDays`, `pages[list: Receipt].columns`. */
  at: string;
  value?: unknown;
  /** `add` into a list: the element it goes after (`fetch`, `list: Receipt`, `2`); default the end. */
  after?: string;
}

export type PartEditKind = "add" | "change" | "remove";

/** An edit as applied: what kind it is, where it landed, and the value there before (a change, a remove) and after. */
export interface AppliedEdit {
  at: string;
  kind: PartEditKind;
  /** The place as keys and indexes, in the part as it was when the edit was applied. */
  path: (string | number)[];
  before?: unknown;
  value?: unknown;
}

export type EditsResult = { ok: true; source: string; applied: AppliedEdit[] } | { ok: false; errors: { at: string; message: string }[] };

/** A segment of a place: a key of a map, an index of a list, or an element of a list picked by what it has. */
type Segment = { key: string } | { index: number } | { by: string | null; value: string };

/**
 * M72-T4: the part's YAML with the edits applied, in order (each on the part as the ones before it left it), or what
 * went wrong with each one that didn't apply: then none is applied. Comments and the order of keys stay as they were.
 */
export function applyEdits(source: string, edits: PartEdit[]): EditsResult {
  const doc = parseDocument(source);
  if (doc.errors.length > 0) return { ok: false, errors: [{ at: "", message: `the part isn't valid YAML: ${doc.errors[0].message}` }] };
  const applied: AppliedEdit[] = [];
  const errors: { at: string; message: string }[] = [];
  for (const edit of edits) {
    const result = applyOne(doc, edit);
    if (typeof result === "string") errors.push({ at: edit.at, message: result });
    else applied.push(result);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, source: doc.toString({ lineWidth: 0 }), applied };
}

function applyOne(doc: Document, edit: PartEdit): AppliedEdit | string {
  let segments: Segment[];
  try {
    segments = parsePlace(edit.at);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (segments.length === 0) return "say where: a place in the part, e.g. types.Receipt.fields.vat";
  if (edit.op !== "remove" && edit.value === undefined) return `${edit.op} needs a value`;
  const root: unknown = doc.toJS();

  // Every segment but the last must be there; the last one is what the edit is about.
  const path: (string | number)[] = [];
  let node = root;
  for (const [i, segment] of segments.entries()) {
    const last = i === segments.length - 1;
    const step = resolve(node, segment, placeOf(segments.slice(0, i)));
    if (typeof step === "string") {
      // Not there: only an add of a new key, at the end of the place, may name it.
      const key = "key" in segment ? segment.key : "by" in segment && segment.by === null ? segment.value : null;
      if (last && edit.op === "add" && key !== null && isObject(node)) {
        path.push(key);
        doc.setIn(path, doc.createNode(edit.value));
        return { at: edit.at, kind: "add", path, value: edit.value };
      }
      return step;
    }
    path.push(step.at);
    node = step.node;
  }

  if (edit.op === "set") {
    doc.setIn(path, doc.createNode(edit.value));
    return { at: edit.at, kind: "change", path, before: node, value: edit.value };
  }
  if (edit.op === "remove") {
    doc.deleteIn(path);
    return { at: edit.at, kind: "remove", path, before: node };
  }
  // add at a place that is there: a list gets the value as a new element; anything else is already there.
  if (!Array.isArray(node)) return `${edit.at} is already there: set it, or add a new place inside it`;
  const list = doc.getIn(path, true);
  if (!isSeq(list)) return `${edit.at} isn't a list`;
  let index = node.length;
  if (edit.after !== undefined) {
    let after: Segment;
    try {
      after = elementSelector(edit.after);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    const found = resolve(node, after, edit.at);
    if (typeof found === "string") return `after: ${found}`;
    index = (found.at as number) + 1;
  }
  list.items.splice(index, 0, doc.createNode(edit.value));
  return { at: edit.at, kind: "add", path: [...path, index], value: edit.value };
}

/** Where a segment leads in a value: the key or index there and what is there, or why it leads nowhere. */
function resolve(node: unknown, segment: Segment, where: string): { at: string | number; node: unknown } | string {
  const here = where || "the part";
  if (Array.isArray(node)) {
    if ("index" in segment) {
      return segment.index < node.length ? { at: segment.index, node: node[segment.index] } : `${here} has ${node.length} element(s): no [${segment.index}]`;
    }
    const value = "key" in segment ? segment.key : segment.value;
    const by = "by" in segment ? segment.by : null;
    const matches = node.flatMap((element, i) => (picks(element, by, value) ? [i] : []));
    if (matches.length === 1) return { at: matches[0], node: node[matches[0]] };
    const named = by ? `${by}: ${value}` : value;
    if (matches.length > 1) return `${matches.length} elements of ${here} are ${named}: pick one by its index, e.g. ${here}[${matches[0]}]`;
    return `no ${named} in ${here} (there are: ${node.map((e, i) => elementName(e) ?? `[${i}]`).join(", ") || "none"})`;
  }
  if (isObject(node)) {
    if ("index" in segment) return `${here} isn't a list: name a key, not [${segment.index}]`;
    if ("by" in segment && segment.by !== null) return `${here} isn't a list: name a key, not [${segment.by}: ${segment.value}]`;
    const key = "key" in segment ? segment.key : segment.value;
    if (Object.hasOwn(node, key)) return { at: key, node: node[key] };
    return `no "${key}" in ${here} (there are: ${Object.keys(node).join(", ") || "none"})`;
  }
  return `${here} is a value, not a map or a list`;
}

/**
 * An element a list's segment names: `[list: Receipt]` one whose `list` is Receipt; `fetch` or `[fetch]` one that is
 * "fetch", or whose id, field, name or key is (a step by its id, a column by its field).
 */
function picks(element: unknown, by: string | null, value: string): boolean {
  if (by !== null) return isObject(element) && String(element[by]) === value;
  if (typeof element === "string" || typeof element === "number") return String(element) === value;
  return elementName(element) === value;
}

/** What a list's element is called in a place: a text itself, a step by its id, a page by its kind and type; null: nothing. */
export function elementName(element: unknown): string | null {
  if (typeof element === "string" || typeof element === "number") return String(element);
  if (!isObject(element)) return null;
  for (const key of ["id", "field", "name", "key"]) if (typeof element[key] === "string") return element[key];
  // A page: by its kind and type (list: Receipt).
  for (const kind of ["list", "view", "form", "report"]) if (typeof element[kind] === "string") return `${kind}: ${element[kind]}`;
  return null;
}

/** M72-T6: a place's names in a part, a list's element by its own (else its index); null: it isn't there, or is no place. */
export function placeNames(part: unknown, at: string): string[] | null {
  let segments: Segment[];
  try {
    segments = parsePlace(at);
  } catch {
    return null;
  }
  if (segments.length === 0) return null;
  const names: string[] = [];
  let node = part;
  for (const segment of segments) {
    const step = resolve(node, segment, at);
    if (typeof step === "string") return null;
    names.push(typeof step.at === "number" ? (elementName(step.node) ?? `[${step.at}]`) : step.at);
    node = step.node;
  }
  return names;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * M72-T4: a place, as segments: names between dots (`types.Receipt.fields.vat`); a key with a dot in it quoted
 * (`fields["company.name"]`); a list's element by its index (`[2]`), by what one of its keys is (`[list: Receipt]`),
 * or by its name (`steps.fetch`, `[fetch]`).
 */
export function parsePlace(at: string): Segment[] {
  const segments: Segment[] = [];
  let i = 0;
  const text = at.trim();
  while (i < text.length) {
    if (text[i] === ".") {
      if (i === 0 || i === text.length - 1 || text[i + 1] === ".") throw new Error(`"${at}": a name is missing between dots`);
      i++;
      continue;
    }
    if (text[i] === "[") {
      const end = closing(text, i);
      if (end < 0) throw new Error(`"${at}": a [ isn't closed`);
      segments.push(bracketed(text.slice(i + 1, end), at));
      i = end + 1;
      continue;
    }
    let end = i;
    while (end < text.length && text[end] !== "." && text[end] !== "[") end++;
    const name = text.slice(i, end).trim();
    if (!name) throw new Error(`"${at}": a name is missing`);
    segments.push({ key: name });
    i = end;
  }
  return segments;
}

/** The end of a bracket, past quotes inside it. */
function closing(text: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "]") return i;
  }
  return -1;
}

function bracketed(inside: string, at: string): Segment {
  const content = inside.trim();
  if (!content) throw new Error(`"${at}": [] is empty`);
  const quoted = /^(["'])(.*)\1$/.exec(content);
  if (quoted) return { by: null, value: quoted[2] };
  return elementSelector(content);
}

/** `2`, `list: Receipt`, `fetch`: as inside brackets, and as `after` says it. */
function elementSelector(text: string): Segment {
  const content = text.trim().replace(/^\[(.*)\]$/, "$1").trim();
  if (/^\d+$/.test(content)) return { index: Number(content) };
  const pair = /^([A-Za-z_][\w-]*)\s*:\s*(.+)$/.exec(content);
  if (pair) return { by: pair[1], value: pair[2].trim().replace(/^(["'])(.*)\1$/, "$2") };
  return { by: null, value: content.replace(/^(["'])(.*)\1$/, "$2") };
}

/** A place said back, as segments so far: in what went wrong. */
function placeOf(segments: Segment[]): string {
  return segments
    .map((s, i) => {
      if ("index" in s) return `[${s.index}]`;
      if ("by" in s) return s.by ? `[${s.by}: ${s.value}]` : `[${s.value}]`;
      return /[.[\]]/.test(s.key) ? `["${s.key}"]` : `${i > 0 ? "." : ""}${s.key}`;
    })
    .join("");
}
