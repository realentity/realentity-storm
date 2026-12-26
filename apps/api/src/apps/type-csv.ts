import { fieldOf, groupValue, maskSealed, type AppListView, type PageColumn, type ViewRow } from "@realentity/storm-shared";

/**
 * M68-T4: a list as CSV (RFC 4180): a heading row of its columns' labels, then its rows in the order the list shows
 * them, each value as the list shows it: a ref by its title, a stage by its state's title, money with its currency,
 * yes/no, a list's values joined, a file by its name, a sealed value `***`; a date as its day (2026-11-25), so a
 * spreadsheet reads it as one. A grouped list starts each row with its group. Plain functions: no HTTP, as type-list.ts.
 */
export function listCsv(view: Pick<AppListView, "page" | "rows" | "groups">): string {
  const { page } = view;
  const group = page.group;
  const labelOf = new Map((view.groups ?? []).map((g) => [g.value, g.label]));
  const heading = [...(group ? [group.by.label] : []), ...page.columns.map((c) => c.label)];
  const lines = view.rows.map((shown) => {
    const row = maskSealed(shown);
    const at = group
      ? [labelOf.get(row.group !== undefined ? row.group : groupValue(fieldOf(row, group.by.field), group.period)) ?? "—"]
      : [];
    return [...at, ...page.columns.map((c) => cellText(row, c))];
  });
  // A byte order mark, so a spreadsheet opens it as UTF-8 (Cyrillic, €).
  return "\uFEFF" + [heading, ...lines].map((cells) => cells.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** A value as the list shows it, as text. */
export function cellText(row: ViewRow, column: PageColumn): string {
  const value = fieldOf(row, column.field);
  if (value === undefined || value === null || value === "") return "";
  // A ref (or a credential) by what it names.
  const title = row.titles?.[column.field];
  if (title !== undefined) return title;
  const state = column.titles?.[plain(value)];
  if (state !== undefined) return state;
  switch (column.as) {
    case "money": {
      const n = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(n)) return plain(value);
      const currency = column.currency ? plain(fieldOf(row, column.currency) ?? "") : "";
      return currency ? `${n.toFixed(2)} ${currency}` : n.toFixed(2);
    }
    case "date":
      return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : plain(value);
    case "yesno":
      return value === true || value === "true" || value === 1 ? "yes" : "no";
    case "file":
    case "image":
      return typeof value === "object" && !Array.isArray(value) && typeof (value as { name?: unknown }).name === "string"
        ? (value as { name: string }).name
        : plain(value);
    default:
      return plain(value);
  }
}

/** Text for any value: a list of plain values joined, anything else as JSON. */
function plain(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) && value.every((v) => typeof v !== "object" || v === null)) return value.join(", ");
  return JSON.stringify(value);
}

/**
 * One cell: quoted when it holds a comma, a quote or a line break (a quote doubled). Text a spreadsheet would run as a
 * formula (=, +, -, @, a tab or a return first) is kept as text with a ' before it: a value written by a pipeline from
 * an email must not become a formula in the user's spreadsheet.
 */
export function csvCell(text: string): string {
  const safe = /^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?( [A-Z]{3})?$/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
