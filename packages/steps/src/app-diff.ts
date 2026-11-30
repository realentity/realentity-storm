import { canonicalJson, pageKind, type AppDefinition, type DataType, type EntityField, type Stages } from "@realentity/storm-shared";

/**
 * What changed between two versions of an App (M30), a line each: shown with the version. No line is no change: a save
 * makes no version of it. So every change has one (M72-T6: a type's moves and its `mine` had none), the order of types,
 * fields and pages too: it is how they are shown.
 */
export function diffApps(before: AppDefinition, after: AppDefinition): string[] {
  const lines: string[] = [];
  for (const field of ["name", "description", "icon"] as const) {
    if (before[field] !== after[field]) lines.push(`${field}: ${before[field] ?? "none"} → ${after[field] ?? "none"}`);
  }
  for (const name of Object.keys(before.types)) if (!(name in after.types)) lines.push(`type ${name} removed`);
  for (const [name, type] of Object.entries(after.types)) {
    const old = before.types[name];
    if (!old) {
      lines.push(`type ${name} added (${Object.keys(type.fields).length} fields)`);
      continue;
    }
    if (old.description !== type.description) lines.push(`${name} description: ${old.description ?? "none"} → ${type.description ?? "none"}`);
    if (old.mine !== type.mine) lines.push(`${name} mine: ${old.mine} → ${type.mine}`);
    if (old.key !== type.key) lines.push(`${name} key: ${old.key} → ${type.key}`);
    if (old.title !== type.title) lines.push(`${name} title: ${old.title ?? "the key"} → ${type.title ?? "the key"}`);
    const [oldFields, fields] = [written(old), written(type)];
    for (const field of Object.keys(oldFields)) if (!(field in fields)) lines.push(`${name}.${field} removed`);
    for (const [field, value] of Object.entries(fields)) {
      const was = oldFields[field];
      if (!was) lines.push(`${name}.${field} added (${describe(value)})`);
      else if (canonicalJson(was) !== canonicalJson(value)) {
        const [from, to] = [describe(was), describe(value)];
        lines.push(from === to ? `${name}.${field}: ${changedKeys(was, value).join(", ")} changed` : `${name}.${field}: ${from} → ${to}`);
      }
    }
    if (reordered(Object.keys(oldFields), Object.keys(fields))) lines.push(`${name}: fields in another order`);
    lines.push(...diffStages(name, old.stages, type.stages));
  }
  if (reordered(Object.keys(before.types), Object.keys(after.types))) lines.push("types in another order");
  const pages = (app: AppDefinition) =>
    new Map(
      app.pages.map((p) => {
        const [kind, type] = pageKind(p);
        return [kind === "form" ? `form of ${type}` : `${kind} page of ${type}`, p];
      }),
    );
  const [was, now] = [pages(before), pages(after)];
  for (const name of was.keys()) if (!now.has(name)) lines.push(`${name} removed`);
  for (const [name, page] of now) {
    if (!was.has(name)) lines.push(`${name} added`);
    else if (canonicalJson(was.get(name)) !== canonicalJson(page)) lines.push(`${name} changed`);
  }
  if (reordered([...was.keys()], [...now.keys()])) lines.push("pages in another order");
  // M50: its slots (shared by its pipelines).
  const [needsBefore, needsAfter] = [before.needs ?? {}, after.needs ?? {}];
  for (const slot of Object.keys(needsBefore)) if (!(slot in needsAfter)) lines.push(`slot ${slot} removed`);
  for (const [slot, need] of Object.entries(needsAfter)) {
    if (!(slot in needsBefore)) lines.push(`slot ${slot} added (${need.kind})`);
    else if (canonicalJson(needsBefore[slot]) !== canonicalJson(need)) lines.push(`slot ${slot} changed`);
  }
  // M66: the other Apps' types it reads.
  const [usesBefore, usesAfter] = [before.uses ?? {}, after.uses ?? {}];
  for (const name of Object.keys(usesBefore)) if (!(name in usesAfter)) lines.push(`use ${name} removed`);
  for (const [name, use] of Object.entries(usesAfter)) {
    if (!(name in usesBefore)) lines.push(`use ${name} added (${use.from.app} › ${use.from.type})`);
    else if (canonicalJson(usesBefore[name]) !== canonicalJson(use)) lines.push(`use ${name} changed`);
  }
  return lines;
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
  const lines: string[] = [];
  if (before.field !== after.field) lines.push(`${type} stage field: ${before.field} → ${after.field}`);
  if (before.label !== after.label) lines.push(`${type} stage label: ${before.label ?? "none"} → ${after.label ?? "none"}`);
  for (const state of before.states) if (!after.states.includes(state)) lines.push(`${type} stage ${state} removed`);
  for (const state of after.states) if (!before.states.includes(state)) lines.push(`${type} stage ${state} added`);
  if (reordered(before.states, after.states)) lines.push(`${type} stages in another order`);
  if (before.initial !== after.initial) lines.push(`${type} first stage: ${before.initial} → ${after.initial}`);
  if (canonicalJson(before.moves) !== canonicalJson(after.moves)) lines.push(`${type} moves between stages changed`);
  return lines;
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
