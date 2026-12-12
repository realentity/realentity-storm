import { canonicalJson, entityValueAt, fieldValue, type AppDefinition, type AppIssue, type DataType, type EntityField } from "@realentity/storm-shared";

/** A saved entity, as it is stored: what pipelines wrote, what the user did, its stage and when it reached each. */
export interface StoredItem {
  type: string;
  key: string;
  value: Record<string, unknown>;
  mine: Record<string, unknown>;
  stage: string | null;
  stageDates: Record<string, string>;
}

/** Every entity of a type once, those no longer in their source too, only as many at a time as fit in memory. */
export type ReadItems = (type: string) => AsyncIterable<StoredItem[]>;

type Stops = (item: StoredItem) => boolean;
/** Why a change can't be made, by how many entities are in its way. */
type Why = (items: string, one: boolean) => string;

/** A change that may be refused: when any entity of the type is in its way. */
interface Rule {
  type: string;
  path: string;
  stops: Stops;
  why: Why;
}

/**
 * What may change of a field that has data (an enum may also get new values): what doesn't say what its values mean.
 * Anything else is refused, an option added later too, until it is here.
 */
const FREE: readonly string[] = ["label", "help", "required", "when", "match", "unique", "caseSensitive", "control"];

/** Options that mean the same when false as when left out. Not all do: `unique` is on until it is false. */
const OFF: readonly string[] = ["encrypted", "auto"];

/** Kinds Storm keeps more of than the value: only what it attached, or the user chose, is one. */
const KEPT: readonly EntityField["type"][] = ["file", "image", "credential"];

/**
 * M72-T7e: why the saved data doesn't allow a version of an App, an issue each; none: it does. A save never changes
 * data, so a version that would leave some of it out, or change what it means, is refused. Reads only, and only the
 * types with a change that may be refused.
 */
export async function dataIssues(before: AppDefinition, after: AppDefinition, read: ReadItems): Promise<AppIssue[]> {
  const types = new Set([...Object.keys(before.types), ...Object.keys(after.types)]);
  const rules = [...types].flatMap((type) => rulesOf(type, own(before.types, type), own(after.types, type)));
  const stopped = new Map<Rule, number>();
  for (const type of new Set(rules.map((rule) => rule.type))) {
    const about = rules.filter((rule) => rule.type === type);
    for await (const batch of read(type)) {
      for (const item of batch) for (const rule of about) if (rule.stops(item)) stopped.set(rule, (stopped.get(rule) ?? 0) + 1);
    }
  }
  return rules.flatMap((rule) => {
    const n = stopped.get(rule) ?? 0;
    return n > 0 ? [{ path: rule.path, message: rule.why(n === 1 ? "1 item" : `${n} items`, n === 1) }] : [];
  });
}

function rulesOf(type: string, was: DataType | undefined, now: DataType | undefined): Rule[] {
  const rule = (path: string, stops: Stops, why: Why): Rule => ({ type, path, stops, why });
  const any = () => true;
  if (!now) return [rule(type, any, (items) => `can't be removed: it has ${items}`)];
  if (!was) {
    const unfit = (item: StoredItem) => !fitsType(now, item);
    return [rule(type, unfit, (items, one) => `can't be added like this: ${items} saved under this name before ${one ? "doesn't" : "don't"} fit it`)];
  }

  const rules: Rule[] = [];
  if (was.key !== now.key) rules.push(rule(`${type} key`, any, (items) => `can't change from ${was.key} to ${now.key}: ${type} has ${items}`));
  if (was.mine !== now.mine) rules.push(rule(`${type} mine`, any, (items) => `can't change: ${type} has ${items}`));

  const [old, fresh] = [written(was), written(now)];
  for (const [name, field] of Object.entries(old)) {
    const next = own(fresh, name);
    const holds = (item: StoredItem) => holding(item, name);
    if (!next) rules.push(rule(`${type}.${name}`, holds, (items, one) => `can't be removed: ${haveValue(items, one)}`));
    else if (!sameMeaning(field, next)) {
      rules.push(rule(`${type}.${name}`, holds, (items, one) => `can't change like this: ${haveValue(items, one)}. Add a new field instead`));
    }
  }
  for (const [name, field] of Object.entries(fresh)) {
    if (own(old, name)) continue;
    const unfit = (item: StoredItem) => !fitsField(field, item, name);
    rules.push(rule(`${type}.${name}`, unfit, (items, one) => `can't be added like this: ${haveValue(items, one)} saved under this name before`));
  }
  return [...rules, ...stageRules(type, was, now, old).map(({ path, stops, why }) => rule(path, stops, why))];
}

function stageRules(type: string, { stages: was }: DataType, { stages: now }: DataType, old: Record<string, EntityField>): Omit<Rule, "type">[] {
  const path = `${type} stages`;
  if (!now) {
    if (!was) return [];
    const staged = (item: StoredItem) => item.stage !== null || Object.keys(item.stageDates).length > 0;
    return [{ path, stops: staged, why: (items, one) => `can't be removed: ${items} ${one ? "has" : "have"} a stage or stage dates` }];
  }
  const rules: Omit<Rule, "type">[] = [];
  // The stage is shown over a value of that name. One of a field it takes the name of is that field's, removed above.
  if (now.field !== was?.field && !own(old, now.field)) {
    rules.push({ path, stops: (item) => holding(item, now.field), why: (items, one) => `can't be in "${now.field}": ${haveValue(items, one)} saved under this name before` });
  }
  if (!was) {
    const unknown = (item: StoredItem) => item.stage !== null && !now.states.includes(item.stage);
    rules.push({ path, stops: unknown, why: (items, one) => `can't be added like this: ${items} ${one ? "is" : "are"} in a stage from before that isn't one of them` });
    return rules;
  }
  for (const state of was.states.filter((s) => !now.states.includes(s))) {
    rules.push({ path: `${type} stage ${state}`, stops: (item) => item.stage === state, why: (items, one) => `can't be removed: ${items} ${one ? "is" : "are"} in it` });
  }
  if (was.initial !== now.initial) {
    rules.push({
      path,
      stops: (item) => item.stage === null,
      why: (items, one) => `can't begin with ${now.initial} instead of ${was.initial}: ${items} ${one ? "has" : "have"} no stage set, so ${one ? "it counts" : "they count"} as in the first`,
    });
  }
  return rules;
}

/**
 * Whether a field's values still mean the same: all but what is free is as it was, and an enum keeps its values. M76: a
 * list of text given values (only those, from now on) or no longer limited to them doesn't.
 */
function sameMeaning(was: EntityField, now: EntityField): boolean {
  const meaning = (field: EntityField) =>
    Object.fromEntries(
      Object.entries(field).filter(([option, value]) => ![...FREE, "values"].includes(option) && value !== undefined && !(value === false && OFF.includes(option))),
    );
  return (
    canonicalJson(meaning(was)) === canonicalJson(meaning(now)) &&
    (was.values === undefined) === (now.values === undefined) &&
    (was.values ?? []).every((value) => now.values?.includes(value))
  );
}

/** Whether an entity saved under a type's name, before there was one, is as one of its entities. */
function fitsType(type: DataType, item: StoredItem): boolean {
  const key = entityValueAt(item.value, type.key);
  if ((typeof key !== "string" && typeof key !== "number") || String(key) !== item.key) return false;
  if (type.stages && holding(item, type.stages.field)) return false;
  if (item.stage !== null && !type.stages?.states.includes(item.stage)) return false;
  return Object.entries(written(type)).every(([name, field]) => fitsField(field, item, name));
}

/** Whether what was saved under a field's name, before there was one, is as its value. */
function fitsField(field: EntityField, item: StoredItem, name: string): boolean {
  const found = parts(item, name).filter(has);
  if (found.length === 0) return true;
  if (field.mine || field.encrypted || KEPT.includes(field.type)) return false;
  return found.every((value) => fieldValue(field, value).ok);
}

/** A type's fields as written: without its stage's own, which its stages say. */
function written(type: DataType): Record<string, EntityField> {
  return Object.fromEntries(Object.entries(type.fields).filter(([name]) => name !== type.stages?.field));
}

function holding(item: StoredItem, field: string): boolean {
  return parts(item, field).some(has);
}

/** A field's value as a pipeline wrote it, and as the user set it. */
function parts(item: StoredItem, field: string): [unknown, unknown] {
  return [entityValueAt(item.value, field), own(item.mine, field)];
}

function haveValue(items: string, one: boolean): string {
  return `${items} ${one ? "has" : "have"} a value`;
}

function own<T>(record: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

function has(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0);
}
