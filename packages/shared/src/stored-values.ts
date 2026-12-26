import { entityValueAt, setAt } from "./app";

/**
 * M74-T5b2: a data item's values as stored. What its type's fields name, by the fields' ids (a dotted field's whole
 * path is one id); the rest kept as it came (`extra`): keys no field names, and what holds them. The App's text and
 * everything that reads a data item name its fields by acronym; only the data items' resolver turns one into the other,
 * and back, exactly: `fromStored(toStored(value))` is `value` again.
 */
export interface StoredValues {
  byId: Record<string, unknown>;
  extra: Record<string, unknown>;
}

const depth = (path: string) => path.split(".").length;

/** The value with a field's path taken out, and what held only it taken out too (it was there for that field). */
function takeOut(value: Record<string, unknown>, path: string): void {
  const segments = path.split(".");
  for (let end = segments.length; end >= 1; end--) {
    const holder = end === 1 ? value : entityValueAt(value, segments.slice(0, end - 1).join("."));
    if (!holder || typeof holder !== "object" || Array.isArray(holder)) return;
    const record = holder as Record<string, unknown>;
    const key = segments[end - 1];
    // The leaf goes; a holder goes only once nothing else is in it.
    if (end < segments.length && Object.keys(record[key] as Record<string, unknown>).length > 0) return;
    delete record[key];
  }
}

/**
 * A data item's values (or the user's), by acronym, as stored: `fields` is each field's path → its id. A field is
 * taken deepest first, so one inside another's object (`issuer.name` beside `issuer`) is its own.
 */
export function toStored(value: Readonly<Record<string, unknown>>, fields: ReadonlyMap<string, string>): StoredValues {
  const extra = structuredClone(value) as Record<string, unknown>;
  const byId: Record<string, unknown> = {};
  const paths = [...fields.keys()].sort((a, b) => depth(b) - depth(a) || a.localeCompare(b));
  for (const path of paths) {
    const found = entityValueAt(extra, path);
    if (found === undefined) continue;
    byId[fields.get(path)!] = found;
    takeOut(extra, path);
  }
  return { byId, extra };
}

/**
 * The values as stored, by acronym again: `fields` is each field's id → its path. An id no field has any more (its
 * field removed) is left out: a field removed is gone for good.
 */
export function fromStored(stored: Readonly<StoredValues>, fields: ReadonlyMap<string, string>): Record<string, unknown> {
  const value = structuredClone(stored.extra);
  const named = Object.entries(stored.byId).flatMap(([id, v]): [string, unknown][] => {
    const path = fields.get(id);
    return path === undefined ? [] : [[path, v]];
  });
  for (const [path, v] of named.sort(([a], [b]) => depth(a) - depth(b) || a.localeCompare(b))) setAt(value, path, structuredClone(v));
  return value;
}

/** Keys renamed through a map (state → its id, or back); one the map hasn't is left out. */
export function renamedKeys<T>(record: Readonly<Record<string, T>>, names: ReadonlyMap<string, string>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).flatMap(([key, v]): [string, T][] => (names.has(key) ? [[names.get(key)!, v]] : [])));
}
