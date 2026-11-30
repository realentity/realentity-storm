import { canonicalJson, pageKind, type AppDefinition, type DataType, type EntityField, type Stages } from "@realentity/storm-shared";

/** M72-T6: one change of an App: its kind, its line, and what of a type it is about (none: not about a type's data). */
export interface AppChange {
  kind: "add" | "change" | "remove";
  line: string;
  type?: string;
  /** `type`: the whole type. `key`: what identifies its entities. `stages`: all of them; `state`: one. */
  part?: { of: "type" | "key" | "stages" } | { of: "field" | "state"; name: string };
}

/** What changed between two versions of an App (M30), a line each: shown with the version. */
export function diffApps(before: AppDefinition, after: AppDefinition): string[] {
  return appChanges(before, after).map((change) => change.line);
}

/**
 * M72-T6: what changed between two versions of an App, each as an add, a change or a remove. None is no change: a save
 * makes no version of it. So every change is here (a type's moves and its `mine` weren't), the order of types, fields
 * and pages too: it is how they are shown.
 */
export function appChanges(before: AppDefinition, after: AppDefinition): AppChange[] {
  const changes: AppChange[] = [];
  const say = (kind: AppChange["kind"], line: string, type?: string, part?: AppChange["part"]) =>
    changes.push({ kind, line, ...(type ? { type } : {}), ...(part ? { part } : {}) });
  for (const field of ["name", "description", "icon"] as const) {
    if (before[field] !== after[field]) say("change", `${field}: ${before[field] ?? "none"} → ${after[field] ?? "none"}`);
  }
  for (const name of Object.keys(before.types)) if (!(name in after.types)) say("remove", `type ${name} removed`, name, { of: "type" });
  for (const [name, type] of Object.entries(after.types)) {
    const old = before.types[name];
    if (!old) {
      say("add", `type ${name} added (${Object.keys(type.fields).length} fields)`, name, { of: "type" });
      continue;
    }
    if (old.description !== type.description) say("change", `${name} description: ${old.description ?? "none"} → ${type.description ?? "none"}`);
    if (old.mine !== type.mine) say("change", `${name} mine: ${old.mine} → ${type.mine}`);
    if (old.key !== type.key) say("change", `${name} key: ${old.key} → ${type.key}`, name, { of: "key" });
    if (old.title !== type.title) say("change", `${name} title: ${old.title ?? "the key"} → ${type.title ?? "the key"}`);
    const [oldFields, fields] = [written(old), written(type)];
    for (const field of Object.keys(oldFields)) if (!(field in fields)) say("remove", `${name}.${field} removed`, name, { of: "field", name: field });
    for (const [field, value] of Object.entries(fields)) {
      const was = oldFields[field];
      if (!was) say("add", `${name}.${field} added (${describe(value)})`, name, { of: "field", name: field });
      else if (canonicalJson(was) !== canonicalJson(value)) {
        const [from, to] = [describe(was), describe(value)];
        const line = from === to ? `${name}.${field}: ${changedKeys(was, value).join(", ")} changed` : `${name}.${field}: ${from} → ${to}`;
        say("change", line, name, { of: "field", name: field });
      }
    }
    if (reordered(Object.keys(oldFields), Object.keys(fields))) say("change", `${name}: fields in another order`);
    changes.push(...diffStages(name, old.stages, type.stages));
  }
  if (reordered(Object.keys(before.types), Object.keys(after.types))) say("change", "types in another order");
  const pages = (app: AppDefinition) =>
    new Map(
      app.pages.map((p) => {
        const [kind, type] = pageKind(p);
        return [kind === "form" ? `form of ${type}` : `${kind} page of ${type}`, p];
      }),
    );
  const [was, now] = [pages(before), pages(after)];
  for (const name of was.keys()) if (!now.has(name)) say("remove", `${name} removed`);
  for (const [name, page] of now) {
    if (!was.has(name)) say("add", `${name} added`);
    else if (canonicalJson(was.get(name)) !== canonicalJson(page)) say("change", `${name} changed`);
  }
  if (reordered([...was.keys()], [...now.keys()])) say("change", "pages in another order");
  // M50: its slots (shared by its pipelines).
  const [needsBefore, needsAfter] = [before.needs ?? {}, after.needs ?? {}];
  for (const slot of Object.keys(needsBefore)) if (!(slot in needsAfter)) say("remove", `slot ${slot} removed`);
  for (const [slot, need] of Object.entries(needsAfter)) {
    if (!(slot in needsBefore)) say("add", `slot ${slot} added (${need.kind})`);
    else if (canonicalJson(needsBefore[slot]) !== canonicalJson(need)) say("change", `slot ${slot} changed`);
  }
  // M66: the other Apps' types it reads.
  const [usesBefore, usesAfter] = [before.uses ?? {}, after.uses ?? {}];
  for (const name of Object.keys(usesBefore)) if (!(name in usesAfter)) say("remove", `use ${name} removed`);
  for (const [name, use] of Object.entries(usesAfter)) {
    if (!(name in usesBefore)) say("add", `use ${name} added (${use.from.app} › ${use.from.type})`);
    else if (canonicalJson(usesBefore[name]) !== canonicalJson(use)) say("change", `use ${name} changed`);
  }
  return changes;
}

/** A type's fields as written: without its stage's own, which its stages say. */
function written(type: DataType): Record<string, EntityField> {
  return Object.fromEntries(Object.entries(type.fields).filter(([name]) => name !== type.stages?.field));
}

/** A type's stages (M32): its states, the first one, who may move what where, and the field that holds it. */
function diffStages(type: string, before: Stages | undefined, after: Stages | undefined): AppChange[] {
  if (!before && !after) return [];
  if (!after) return [{ kind: "remove", line: `${type} stages removed (${before!.states.join(", ")})`, type, part: { of: "stages" } }];
  if (!before) return [{ kind: "add", line: `${type} stages added (${after.states.join(", ")})`, type, part: { of: "stages" } }];
  const changes: AppChange[] = [];
  const say = (line: string) => changes.push({ kind: "change", line, type });
  if (before.field !== after.field) say(`${type} stage field: ${before.field} → ${after.field}`);
  if (before.label !== after.label) say(`${type} stage label: ${before.label ?? "none"} → ${after.label ?? "none"}`);
  for (const state of before.states) if (!after.states.includes(state)) changes.push({ kind: "remove", line: `${type} stage ${state} removed`, type, part: { of: "state", name: state } });
  for (const state of after.states) if (!before.states.includes(state)) changes.push({ kind: "add", line: `${type} stage ${state} added`, type, part: { of: "state", name: state } });
  if (reordered(before.states, after.states)) say(`${type} stages in another order`);
  if (before.initial !== after.initial) say(`${type} first stage: ${before.initial} → ${after.initial}`);
  if (canonicalJson(before.moves) !== canonicalJson(after.moves)) say(`${type} moves between stages changed`);
  return changes;
}

/** Whether what both have is in another order: what is added or removed doesn't count. */
function reordered(before: string[], after: string[]): boolean {
  const kept = after.filter((name) => before.includes(name));
  return before.filter((name) => after.includes(name)).some((name, i) => name !== kept[i]);
}

function changedKeys(before: object, after: object): string[] {
  const [was, now] = [before as Record<string, unknown>, after as Record<string, unknown>];
  return [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((key) => canonicalJson(was[key]) !== canonicalJson(now[key]));
}

function describe(field: EntityField): string {
  return [
    field.type,
    ...(field.values ? [`(${field.values.join(", ")})`] : []),
    ...(field.required ? ["required"] : []),
    ...(field.mine ? ["mine"] : []),
    ...(field.encrypted ? ["encrypted"] : []),
  ].join(" ");
}
