import { canonicalJson, pageKind, type AppDefinition, type DataType, type EntityField, type Stages } from "@realentity/storm-shared";

/**
 * What changed between two versions of an App (M30), a line each: shown with the version. None is no change: a save
 * makes no version of it. So every change is here (M72-T6: a type's moves and its `mine` weren't), the order of types,
 * fields and pages too: it is how they are shown.
 */
export function diffApps(before: AppDefinition, after: AppDefinition): string[] {
  const changes: string[] = [];
  const say = (line: string) => changes.push(line);
  for (const field of ["title", "acronym", "description", "category", "icon"] as const) {
    if (before[field] !== after[field]) say(`${field}: ${before[field] ?? "none"} → ${after[field] ?? "none"}`);
  }
  for (const name of Object.keys(before.types)) if (!(name in after.types)) say(`type ${name} removed`);
  for (const [name, type] of Object.entries(after.types)) {
    const old = before.types[name];
    if (!old) {
      say(`type ${name} added (${Object.keys(type.fields).length} fields)`);
      continue;
    }
    if (old.description !== type.description) say(`${name} description: ${old.description ?? "none"} → ${type.description ?? "none"}`);
    if (old.mine !== type.mine) say(`${name} mine: ${old.mine} → ${type.mine}`);
    if (old.key !== type.key) say(`${name} key: ${old.key} → ${type.key}`);
    if (old.title !== type.title) say(`${name} title: ${old.title ?? "none"} → ${type.title ?? "none"}`);
    if (old.titleField !== type.titleField) say(`${name} title field: ${old.titleField ?? "the key"} → ${type.titleField ?? "the key"}`);
    const [oldFields, fields] = [written(old), written(type)];
    for (const field of Object.keys(oldFields)) if (!(field in fields)) say(`${name}.${field} removed`);
    for (const [field, value] of Object.entries(fields)) {
      const was = oldFields[field];
      if (!was) say(`${name}.${field} added (${describe(value)})`);
      else if (canonicalJson(was) !== canonicalJson(value)) {
        const [from, to] = [describe(was), describe(value)];
        const line = from === to ? `${name}.${field}: ${changedKeys(was, value).join(", ")} changed` : `${name}.${field}: ${from} → ${to}`;
        say(line);
      }
    }
    if (reordered(Object.keys(oldFields), Object.keys(fields))) say(`${name}: fields in another order`);
    changes.push(...diffStages(name, old.stages, type.stages));
  }
  if (reordered(Object.keys(before.types), Object.keys(after.types))) say("types in another order");
  const pages = (app: AppDefinition) =>
    new Map(
      app.pages.map((p) => {
        const [kind, type] = pageKind(p);
        return [kind === "form" ? `form of ${type}` : `${kind} page of ${type}`, p];
      }),
    );
  const [was, now] = [pages(before), pages(after)];
  for (const name of was.keys()) if (!now.has(name)) say(`${name} removed`);
  for (const [name, page] of now) {
    if (!was.has(name)) say(`${name} added`);
    else if (canonicalJson(was.get(name)) !== canonicalJson(page)) say(`${name} changed`);
  }
  if (reordered([...was.keys()], [...now.keys()])) say("pages in another order");
  // M50: its slots (shared by its pipelines).
  const [needsBefore, needsAfter] = [before.needs ?? {}, after.needs ?? {}];
  for (const slot of Object.keys(needsBefore)) if (!(slot in needsAfter)) say(`slot ${slot} removed`);
  for (const [slot, need] of Object.entries(needsAfter)) {
    if (!(slot in needsBefore)) say(`slot ${slot} added (${need.kind})`);
    else if (canonicalJson(needsBefore[slot]) !== canonicalJson(need)) say(`slot ${slot} changed`);
  }
  // M66: the other Apps' types it reads.
  const [usesBefore, usesAfter] = [before.uses ?? {}, after.uses ?? {}];
  for (const name of Object.keys(usesBefore)) if (!(name in usesAfter)) say(`use ${name} removed`);
  for (const [name, use] of Object.entries(usesAfter)) {
    if (!(name in usesBefore)) say(`use ${name} added (${use.from.app} › ${use.from.type})`);
    else if (canonicalJson(usesBefore[name]) !== canonicalJson(use)) say(`use ${name} changed`);
  }
  return changes;
}

/** A type's fields as written: without its stage's own, which its stages say. */
function written(type: DataType): Record<string, EntityField> {
  return Object.fromEntries(Object.entries(type.fields).filter(([name]) => name !== type.stages?.field));
}

/** A type's stages (M32): its states, the first one, who may move what where, and the field that holds it. */
function diffStages(type: string, before: Stages | undefined, after: Stages | undefined): string[] {
  if (!before && !after) return [];
  if (!after) return [`${type} stages removed (${before!.states.join(", ")})`];
  if (!before) return [`${type} stages added (${after.states.join(", ")})`];
  const changes: string[] = [];
  const say = (line: string) => changes.push(line);
  if (before.field !== after.field) say(`${type} stage field: ${before.field} → ${after.field}`);
  if (before.label !== after.label) say(`${type} stage label: ${before.label ?? "none"} → ${after.label ?? "none"}`);
  for (const state of before.states) if (!after.states.includes(state)) say(`${type} stage ${state} removed`);
  for (const state of after.states) if (!before.states.includes(state)) say(`${type} stage ${state} added`);
  if (reordered(before.states, after.states)) say(`${type} stages in another order`);
  // M74-T4b1: a state's title, where it has one of its own.
  for (const state of after.states.filter((s) => before.states.includes(s))) {
    const [was, now] = [before.titles?.[state], after.titles?.[state]];
    if (was !== now) say(`${type} stage ${state} title: ${was ?? "none"} → ${now ?? "none"}`);
  }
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
