import { entityItem, entityValueAt, fieldValue, isTextList, type AppDefinition, type EntityField } from "@realentity/storm-shared";
import { appChanges, type AppChange } from "./app-diff";

/** A saved entity, as it is stored: what pipelines wrote, what the user did, and its stage. */
export interface StoredEntity {
  value: unknown;
  mine: unknown;
  stage: string | null;
}

/** M72-T6: the saved types whose entities `appLosses` needs, to say what the changes do to them. */
export function typesChanged(before: AppDefinition, after: AppDefinition): string[] {
  return [...new Set(appChanges(before, after).flatMap((c) => (c.kind !== "add" && c.type && c.part ? [c.type] : [])))];
}

/**
 * M72-T6: what a version of an App takes away, a line each: everything it removes, and each change that the saved
 * entities (`stored`, by type) would lose something by, with what happens to how many of them. Saving a version changes
 * no entity itself: what a pipeline wrote for a field its type doesn't have any more goes when one saves the entity
 * again (it writes the whole of it); what the user typed stays, unseen.
 */
export function appLosses(before: AppDefinition, after: AppDefinition, stored: Record<string, StoredEntity[]>): string[] {
  return appChanges(before, after).flatMap((change) => {
    if (change.kind === "add") return [];
    const effect = change.type ? effectOf(change, change.type, before, after, stored[change.type] ?? []) : null;
    if (effect) return [`${change.line}: ${effect}`];
    return change.kind === "remove" ? [change.line] : [];
  });
}

function effectOf(change: AppChange, typeName: string, before: AppDefinition, after: AppDefinition, stored: StoredEntity[]): string | null {
  const { part } = change;
  const [was, now] = [before.types[typeName], after.types[typeName]];
  switch (part?.of) {
    case "type":
      return said(stored.length, (n) => `${n} no longer shown, nor read by pipelines; kept`);
    case "key":
      return said(stored.length, (n, one) => `${n} ${one ? "keeps its" : "keep their"} old key: one saved again may be added a second time`);
    case "stages":
      return said(stored.filter((e) => e.stage !== null).length, (n, one) => `the stage of ${n} is no longer shown, and is lost when a pipeline saves ${one ? "it" : "one"} again`);
    case "state":
      return said(stored.filter((e) => e.stage === part.name).length, (n, one) => `${n} ${one ? "is" : "are"} in it and ${one ? "stays" : "stay"} there: no move leads out of it`);
    case "field":
      return change.kind === "remove"
        ? removed(part.name, stored)
        : changed(part.name, was.fields[part.name], now.fields[part.name], stored, !was.mine && !now.mine);
    default:
      return null;
  }
}

function removed(field: string, stored: StoredEntity[]): string | null {
  const having = stored.filter((e) => has(valueOf(e, field)));
  const written = having.filter((e) => writtenBy(e, field)).length;
  const lost = written > 0 ? `; what a pipeline wrote (${written}) is lost when one saves it again` : "";
  return said(having.length, (n, one) => `${n} ${one ? "has" : "have"} a value, no longer shown and not moved to another field${lost}`);
}

function changed(name: string, was: EntityField, now: EntityField, stored: StoredEntity[], pipelinesWrite: boolean): string | null {
  const effects: (string | null)[] = [];
  if (pipelinesWrite && !was.mine && now.mine) {
    const only = stored.filter((e) => writtenBy(e, name) && !has((e.mine as Record<string, unknown> | null)?.[name]));
    effects.push(said(only.length, (n, one) => `${n} ${one ? "has" : "have"} a value only a pipeline wrote, lost when one saves ${one ? "it" : "them"} again`));
  }
  const values = stored.map((e) => valueOf(e, name)).filter(has);
  // Only what fitted before: what never did isn't this change's.
  const unfit = values.filter((v) => fits(was, v) && !fits(now, v));
  effects.push(said(unfit.length, (n, one) => `${n} ${one ? "has" : "have"} a value that no longer fits`));
  if (was.to && now.to && was.to !== now.to) {
    effects.push(said(values.length, (n, one) => `${n} ${one ? "points" : "point"} at ${was.to}, not ${now.to}`));
  }
  return effects.filter((effect) => effect !== null).join("; ") || null;
}

function fits(field: EntityField, value: unknown): boolean {
  // One value saved before the field was a list of text is read as a list of it (M65).
  return (isTextList(field) && typeof value === "string") || fieldValue(field, value).ok;
}

/** An entity's value as it is shown: the user's over what a pipeline wrote. */
function valueOf(entity: StoredEntity, field: string): unknown {
  return entityValueAt(entityItem(entity.value, entity.mine), field);
}

function writtenBy(entity: StoredEntity, field: string): boolean {
  return has(entityValueAt((entity.value ?? {}) as Record<string, unknown>, field));
}

function has(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0);
}

function said(count: number, effect: (items: string, one: boolean) => string): string | null {
  return count === 0 ? null : effect(count === 1 ? "1 item" : `${count} items`, count === 1);
}
