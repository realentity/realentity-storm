import { canonicalJson } from "@realentity/storm-shared";
import { elementName, placeNames, type PartEditKind } from "./edits";

/** M72-T6: one place of a part that a change touches, as `edit_part` names it, and by its names. */
export interface PlaceChange {
  kind: PartEditKind;
  at: string;
  names: string[];
}

/**
 * M72-T6: every place where a part (its definition) differs from what it was, the smallest that says it: a key, or an
 * element of a list by its name (a step by its id, a page by its kind and type). A list whose elements have no names of
 * their own is one place, and so is one whose elements are in another order.
 */
export function changedPlaces(before: unknown, after: unknown): PlaceChange[] {
  const changes: PlaceChange[] = [];
  compare(before, after, [], "", changes);
  return changes;
}

/**
 * M72-T6: the changes none of these places covers. A place covers itself and all that is in it, and may be one that
 * was there or is there now; one that is in neither covers nothing.
 */
export function beyondPlaces(before: unknown, after: unknown, allowed: string[]): PlaceChange[] {
  const covered = allowed.flatMap((at) => [placeNames(before, at), placeNames(after, at)]).filter((names) => names !== null);
  return changedPlaces(before, after).filter((change) => !covered.some((names) => names.every((name, i) => change.names[i] === name)));
}

function compare(before: unknown, after: unknown, names: string[], at: string, changes: PlaceChange[]): void {
  if (canonicalJson(before) === canonicalJson(after)) return;
  if (isObject(before) && isObject(after)) {
    const inside = (key: string) => (/^[\w-]+$/.test(key) ? [at, key].filter(Boolean).join(".") : `${at}["${key}"]`);
    each(before, after, names, inside, changes);
    return;
  }
  const [was, now] = [byName(before), byName(after)];
  if (was && now) {
    const inside = (name: string) => (/^[A-Za-z_][\w-]*$/.test(name) ? `${at}.${name}` : `${at}[${name}]`);
    each(was, now, names, inside, changes);
    const kept = Object.keys(now).filter((name) => Object.hasOwn(was, name));
    const same = Object.keys(was).filter((name) => Object.hasOwn(now, name));
    if (same.some((name, i) => name !== kept[i])) changes.push({ kind: "change", at, names });
    return;
  }
  changes.push({ kind: "change", at, names });
}

function each(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  names: string[],
  inside: (name: string) => string,
  changes: PlaceChange[],
): void {
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const [was, now] = [Object.hasOwn(before, name) ? before[name] : undefined, Object.hasOwn(after, name) ? after[name] : undefined];
    const there = [...names, name];
    if (was === undefined && now === undefined) continue;
    if (was === undefined) changes.push({ kind: "add", at: inside(name), names: there });
    else if (now === undefined) changes.push({ kind: "remove", at: inside(name), names: there });
    else compare(was, now, there, inside(name), changes);
  }
}

/** A list's elements by their names, in their order; null: not a list, or an element has no name of its own. */
function byName(value: unknown): Record<string, unknown> | null {
  if (!Array.isArray(value)) return null;
  const named = value.map((element: unknown) => [elementName(element), element] as const);
  // A name that is a number would be put first, whatever its place: such a list is one place.
  if (named.some(([name]) => name === null || /^\d+$/.test(name))) return null;
  const entries = Object.fromEntries(named as [string, unknown][]);
  return Object.keys(entries).length === value.length ? entries : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
