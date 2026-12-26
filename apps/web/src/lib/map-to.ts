/**
 * M75-T2: the mapper's sample: the items a `data.mapTo` would map, from the last "Try up to here" (what its `items`
 * names, in what the steps before it gave) or JSON pasted. Kept in the browser only, never saved: it is outside data,
 * perhaps private.
 */

/** A whole reference to a step's output (`{{fetch.items}}`, `{{rows.rows}}`): the step and the keys after it. */
const STEP_REFERENCE = /^\{\{\s*([A-Za-z_][\w-]*)((?:\.[A-Za-z_@$][\w@$-]*)*)\s*\}\}$/;

/** What `items` names in the last try's outputs, as a list of items; null when it names nothing there. */
export function triedItems(items: unknown, outputs: Record<string, unknown>): unknown[] | null {
  if (typeof items !== "string") return null;
  const match = STEP_REFERENCE.exec(items.trim());
  if (!match || !Object.hasOwn(outputs, match[1])) return null;
  let current: unknown = outputs[match[1]];
  for (const key of match[2].split(".").slice(1)) {
    if (current === null || typeof current !== "object" || Array.isArray(current) || !Object.hasOwn(current, key)) return null;
    current = (current as Record<string, unknown>)[key];
  }
  return Array.isArray(current) ? current : null;
}

/** JSON pasted as the sample: a list of items, or one item (an object), or why it isn't one. */
export function pastedItems(text: string): unknown[] | string {
  if (text.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (e) {
    return `isn't JSON: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (Array.isArray(parsed)) return parsed as unknown[];
  if (parsed !== null && typeof parsed === "object") return [parsed];
  return "is JSON, but neither a list of items nor an item (an object)";
}
