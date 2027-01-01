/**
 * Row 54: an App's category, the group it is shown in on the Apps page and among the examples: one free text, matched
 * trimmed and without case ("Money" and "money " are one group), the group named by its first spelling, as a list of
 * text's values are (M65). "Other" is the group of those without one.
 */

export const APP_CATEGORY_MAX = 40;
export const OTHER_CATEGORY = "Other";

export interface CategoryGroup<T> {
  /** Its name, as the first of its items spells it; null: those without one (shown as Other). */
  category: string | null;
  items: T[];
}

/** How two spellings are one category: trimmed, without case. "" (or only spaces) is none. */
export function categoryKey(category: string | null | undefined): string | null {
  const key = (category ?? "").trim().toLocaleLowerCase();
  return key === "" || key === OTHER_CATEGORY.toLocaleLowerCase() ? null : key;
}

/**
 * The items by category: the groups by name, then the ones without (or written Other) last; in each group the items in
 * the order given (the callers' own, by title).
 */
export function groupByCategory<T>(items: readonly T[], categoryOf: (item: T) => string | null | undefined): CategoryGroup<T>[] {
  const groups = new Map<string | null, CategoryGroup<T>>();
  for (const item of items) {
    const raw = categoryOf(item);
    const key = categoryKey(raw);
    let group = groups.get(key);
    if (!group) {
      group = { category: key === null ? null : raw!.trim(), items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.category === null || b.category === null) return a.category === null ? (b.category === null ? 0 : 1) : -1;
    return a.category.localeCompare(b.category);
  });
}

/** The categories in use, each once (its first spelling), by name: what the designer offers. */
export function categoriesInUse(categories: readonly (string | null | undefined)[]): string[] {
  return groupByCategory(categories, (c) => c)
    .flatMap((g) => (g.category === null ? [] : [g.category]));
}
