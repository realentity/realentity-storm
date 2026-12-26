import { type DataType, type EntityField, fieldApplies, fieldValue, setAt } from "./app";

/**
 * M75-T1: a mapper (`data.mapTo`) puts items of another shape (an API's answer, a database's rows, a feed's items, an
 * llm step's values) onto a data type, field by field: for each field of the type, the path of its value in an item.
 * Written from the type's side; nothing guessed and nothing computed (a sum, a join, a condition is data.map's).
 */

/** One step of a path: a key, then perhaps an element of the list there, by index or every one (`[]`). */
export interface MapPathStep {
  key: string;
  index?: number | "each";
}

/** A key of a path: anything but a dot and brackets (`legalName`, `due_date`, `@id`, `dc:creator`). */
const STEP = /^([^.[\]]+)(?:\[(\d{0,4})\])?$/;

/**
 * A path as its steps (`issuer.legalName`, `lines[0].amount`, `labels[].name`), or why it isn't one. Every element
 * (`[]`) at most once.
 */
export function parseMapPath(path: string): MapPathStep[] | string {
  const text = path.trim();
  if (text === "") return "is empty: write where its value is (issuer.legalName)";
  const steps: MapPathStep[] = [];
  for (const part of text.split(".")) {
    const match = STEP.exec(part);
    if (!match) return `"${text}" isn't a path: keys with dots, an element by index (lines[0]) or every one (labels[])`;
    const [, key, index] = match;
    steps.push(index === undefined ? { key } : { key, index: index === "" ? "each" : Number(index) });
  }
  if (steps.filter((s) => s.index === "each").length > 1) return `"${text}" takes every element (\`[]\`) once only`;
  return steps;
}

/** Whether a path takes every element of a list (`labels[].name`): its value is a list. */
export function takesEach(steps: readonly MapPathStep[]): boolean {
  return steps.some((s) => s.index === "each");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The value at a path; undefined where it isn't there. With every element (`[]`), a list of each one's value, those
 * without one left out; undefined when the list isn't there.
 */
export function valueAtPath(item: unknown, steps: readonly MapPathStep[]): unknown {
  let current: unknown = item;
  for (const [i, step] of steps.entries()) {
    if (!isObject(current) || !Object.hasOwn(current, step.key)) return undefined;
    current = current[step.key];
    if (step.index === undefined) continue;
    if (!Array.isArray(current)) return undefined;
    const list: unknown[] = current;
    if (step.index === "each") {
      const rest = steps.slice(i + 1);
      return list.map((element) => (rest.length ? valueAtPath(element, rest) : element)).filter((v) => v !== undefined && v !== null);
    }
    current = list[step.index];
  }
  return current;
}

/** Kinds a mapper doesn't fill: a file is kept by file.keep, a credential is the user's own. */
const NOT_MAPPED: ReadonlySet<EntityField["type"]> = new Set(["file", "image", "credential"]);

/**
 * M75-T2: why a field of the type isn't mapped (null: it is): mine, the stage, a file or a credential. The compiler's
 * check, and the mapper's page, which shows it beside the field.
 */
export function whyNotMapped(type: DataType, name: string): string | null {
  const field = type.fields[name];
  if (field.mine) return "is mine: a pipeline can't write it";
  if (type.stages?.field === name) return "is its stage: data.save's stage: moves it";
  if (NOT_MAPPED.has(field.type)) return `is a ${field.type}: ${field.type === "credential" ? "only the user sets it" : "file.keep keeps one"}`;
  return null;
}

/**
 * M75-T2: the path of a value in an item, from where it is (its keys, and an element's place in a list), as a mapper
 * writes it: `issuer.legalName`, `lines[0].amount`; for a list field, the first element's place is every element
 * (`labels[].name`). Null when no path says it: a key with a dot or a bracket, a list in a list.
 */
export function mapPathTo(place: readonly (string | number)[], each: boolean): string | null {
  const parts: string[] = [];
  let taken = !each;
  for (const step of place) {
    if (typeof step === "number") {
      const last = parts.at(-1);
      if (last === undefined || last.endsWith("]") || step > 9999) return null;
      parts[parts.length - 1] = `${last}[${taken ? step : ""}]`;
      taken = true;
    } else {
      if (step === "" || /[.[\]]/.test(step)) return null;
      parts.push(step);
    }
  }
  if (parts.length === 0) return null;
  return parts.join(".");
}

export interface MapToIssue {
  /** The field of the type, or "" for the mapping as a whole. */
  field: string;
  message: string;
}

/**
 * What is wrong with a mapping onto a type, before any item is read (the compiler's check, and the mapper's page): each
 * name a field of the type a pipeline may write, each path a path (every element only for a list), the key mapped
 * unless Storm makes it.
 */
export function mapToIssues(type: DataType, typeName: string, fields: Record<string, unknown>): MapToIssue[] {
  const issues: MapToIssue[] = [];
  if (type.mine) return [{ field: "", message: `${typeName} is a type of mine: pipelines read it, only the user writes it` }];
  for (const [name, path] of Object.entries(fields)) {
    const field = Object.hasOwn(type.fields, name) ? type.fields[name] : undefined;
    if (!field) {
      issues.push({ field: name, message: `${typeName} has no field "${name}" (fields: ${Object.keys(type.fields).join(", ")})` });
      continue;
    }
    const why = whyNotMapped(type, name);
    if (why) issues.push({ field: name, message: `${typeName}.${name} ${why}` });
    if (typeof path !== "string") {
      issues.push({ field: name, message: "is a path, as text (issuer.legalName)" });
      continue;
    }
    const steps = parseMapPath(path);
    if (typeof steps === "string") issues.push({ field: name, message: steps });
    else if (takesEach(steps) && field.type !== "list") issues.push({ field: name, message: `takes every element (\`[]\`): only a list field does, and ${name} is a ${field.type}` });
  }
  const key = type.fields[type.key];
  if (!Object.hasOwn(fields, type.key) && !key?.auto)
    issues.push({ field: type.key, message: `the key, ${type.key}, is mapped: it tells ${typeName}'s data items apart` });
  return issues;
}

/** An item mapped: its value in the type's shape, or why it was left out. */
export type MappedItem = { ok: true; value: Record<string, unknown> } | { ok: false; key: string | null; problems: string[] };

/**
 * One item onto the type (`fields` checked by mapToIssues): each field's value read at its path as its kind, by the
 * rule data.save has. Not there (or null), a field is left out, so a save keeps what it had; the key and a required
 * field must be there. A value that isn't its kind, or a missing key or required field, leaves the item out, with
 * why: never saved by a guess.
 */
export function mapItem(type: DataType, fields: Record<string, string>, item: unknown): MappedItem {
  if (!isObject(item)) return { ok: false, key: null, problems: ["isn't an object"] };
  const value: Record<string, unknown> = {};
  const problems: string[] = [];
  const missing: string[] = [];
  for (const [name, path] of Object.entries(fields)) {
    const field = type.fields[name];
    const steps = parseMapPath(path);
    if (!field || typeof steps === "string") continue;
    const raw = valueAtPath(item, steps);
    if (raw === undefined || raw === null || raw === "") continue;
    const checked = fieldValue(field, raw);
    if (checked.ok) setAt(value, name, checked.value);
    else problems.push(`${name} (${path}) ${checked.problem}`);
  }
  for (const [name, field] of Object.entries(type.fields)) {
    if (field.mine || !(name === type.key ? !field.auto : field.required && fieldApplies(field, value))) continue;
    if (!Object.hasOwn(fields, name)) continue;
    if (lookup(value, name) === undefined && !problems.some((p) => p.startsWith(`${name} (`))) missing.push(`${name} (${fields[name]}) is missing`);
  }
  problems.push(...missing);
  if (problems.length === 0) return { ok: true, value };
  const key = lookup(value, type.key);
  return { ok: false, key: typeof key === "string" ? key : typeof key === "number" ? String(key) : null, problems };
}

function lookup(value: Record<string, unknown>, name: string): unknown {
  let current: unknown = value;
  for (const segment of name.split(".")) {
    if (!isObject(current)) return undefined;
    current = current[segment];
  }
  return current;
}

/** What a mapper gave: the items in the type's shape, the ones left out (by their place in the input) with why. */
export interface MappedItems {
  items: Record<string, unknown>[];
  invalid: { index: number; key: string | null; problems: string[] }[];
  /**
   * The paths of the key and the required fields that no item has: most likely the answer changed shape. Empty
   * without items.
   */
  absent: string[];
}

/** The items onto the type, each by mapItem; which needed paths none of them has. */
export function mapItems(type: DataType, fields: Record<string, string>, items: readonly unknown[]): MappedItems {
  const mapped: MappedItems = { items: [], invalid: [], absent: [] };
  items.forEach((item, index) => {
    const one = mapItem(type, fields, item);
    if (one.ok) mapped.items.push(one.value);
    else mapped.invalid.push({ index, key: one.key, problems: one.problems });
  });
  if (items.length === 0) return mapped;
  for (const [name, path] of Object.entries(fields)) {
    const field = type.fields[name];
    if (!field || !(name === type.key || field.required)) continue;
    const steps = parseMapPath(path);
    if (typeof steps === "string") continue;
    if (items.every((item) => valueAtPath(item, steps) === undefined)) mapped.absent.push(`${name} (${path})`);
  }
  return mapped;
}

/** M75-T5: a pipeline's mapper as a proposal lists it: its step, the type, each field with its path. */
export interface ProposedMapping {
  step: string;
  type: string;
  fields: { field: string; path: string }[];
}

/**
 * M75-T5: the mappers (data.mapTo) of a pipeline, for the user to check field by field before it is saved: in the
 * order of its type's fields when the App's types are given (as its mapper lists them), else as written.
 */
export function mappingsOf(
  definition: { steps: readonly { id: string; type: string; with?: Record<string, unknown> }[] },
  types?: Readonly<Record<string, DataType>>,
): ProposedMapping[] {
  return definition.steps
    .filter((step) => step.type === "data.mapTo")
    .map((step) => {
      const input = step.with ?? {};
      const type = typeof input.type === "string" ? input.type : "";
      const fields = input.fields !== null && typeof input.fields === "object" && !Array.isArray(input.fields) ? (input.fields as Record<string, unknown>) : {};
      const order = types && Object.hasOwn(types, type) ? Object.keys(types[type].fields) : [];
      const place = (field: string) => (order.includes(field) ? order.indexOf(field) : order.length);
      const mapped = Object.entries(fields).flatMap(([field, path]) => (typeof path === "string" ? [{ field, path }] : []));
      return { step: step.id, type, fields: mapped.sort((a, b) => place(a.field) - place(b.field)) };
    });
}
