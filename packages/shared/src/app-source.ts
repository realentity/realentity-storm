import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Document } from "yaml";
import { z } from "zod";
import { AppDefinitionSchema, type AppDefinition, type AppIssue, type AppUsedByView } from "./app";

/**
 * M35: an App's YAML as the designer sees it. The designer changes the document, never a copy of its data, so the
 * comments and the order things were written in stay; a problem carries its line, to show it on the YAML tab too.
 */

/** The App read from its YAML, or every problem with it: YAML errors, then the definition's, each with its line. */
export function checkAppSource(source: string): { definition: AppDefinition | null; errors: AppIssue[] } {
  const lines = new LineCounter();
  const document = parseDocument(source, { lineCounter: lines, prettyErrors: false });
  if (document.errors.length > 0) {
    return {
      definition: null,
      errors: document.errors.map((error) => ({ path: "", message: error.message.split("\n")[0], line: lines.linePos(error.pos[0]).line })),
    };
  }
  const result = AppDefinitionSchema.safeParse(document.toJS());
  if (result.success) return { definition: result.data, errors: [] };
  return {
    definition: null,
    errors: plainIssues(result.error.issues).map(({ path, message }) => ({ path: path.map(String).join("."), message, line: lineAt(document, lines, path) })),
  };
}

/** An issue as a reader can act on it: where, and what. */
export interface PlainIssue {
  path: (string | number)[];
  message: string;
}

/**
 * Zod's issues, a union's ("Invalid input", M67: the builder retried a report page blind) said as the option that came
 * closest says them: the one whose shape fits best (fewest problems at its top: a key it lacks or doesn't know), then
 * fewest problems in all. A page with a wrong tile is told about the tile, not that it is no page.
 */
export function plainIssues(issues: readonly z.core.$ZodIssue[], at: (string | number)[] = []): PlainIssue[] {
  return issues.flatMap((issue) => {
    const path = [...at, ...issue.path.map((p) => (typeof p === "symbol" ? String(p) : p))];
    // M74-T4b2: a key a map refuses ("Bill" for a type), said as its own check says it ("…: snake_case").
    if (issue.code === "invalid_key" && issue.issues.length > 0) return plainIssues(issue.issues, path);
    if (issue.code !== "invalid_union" || issue.errors.length === 0) return [{ path, message: issue.message }];
    const fit = (option: z.core.$ZodIssue[]) => option.filter((i) => i.path.length <= 1).length * 1000 + option.length;
    const closest = [...issue.errors].sort((a, b) => fit(a) - fit(b))[0];
    return plainIssues(closest, path);
  });
}

/**
 * The line of a path in the document: of its node, or of the nearest one above it that is there (a missing field's
 * type, a missing key's map). Undefined for an empty document.
 */
export function lineAt(document: Document, lines: LineCounter, path: (string | number)[]): number | undefined {
  for (let depth = path.length; depth >= 0; depth--) {
    const node = nodeAt(document, path.slice(0, depth));
    if (node) return lines.linePos(node).line;
  }
  return undefined;
}

/** Where a path's node starts: its key's position in a map (the line to look at), else the node's own. */
function nodeAt(document: Document, path: (string | number)[]): number | undefined {
  if (path.length === 0) return document.contents?.range?.[0];
  const parent = path.length === 1 ? document.contents : document.getIn(path.slice(0, -1), true);
  const last = path.at(-1);
  if (isMap(parent)) {
    const pair = parent.items.find((item) => isScalar(item.key) && String(item.key.value) === String(last));
    const key = pair?.key as { range?: [number, number, number] } | undefined;
    return key?.range?.[0];
  }
  if (isSeq(parent) && typeof last === "number") {
    const item = parent.items[last] as { range?: [number, number, number] } | undefined;
    return item?.range?.[0];
  }
  return undefined;
}

/**
 * A change to an App's YAML as the designer makes it: on the document, with its comments and order. The YAML library
 * writes the whole document its own way (spacing in lists, where comments sit), so only the lines the change touches
 * are taken from it: the document is written before and after the change, and every line the two share is the
 * original line, as written.
 */
export function editAppSource(source: string, edit: (document: Document) => void): string {
  const document = parseDocument(source);
  if (document.errors.length > 0) throw new Error("The YAML has errors: fix them on the YAML tab first");
  const before = render(document);
  edit(document);
  const after = render(document);
  const mine = source.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n");
  const theirs = before.replace(/\n$/, "").split("\n");
  // Their lines are mine one for one when the library didn't join or split any: else all of it is theirs.
  if (mine.length !== theirs.length) return after;
  const changed = after.replace(/\n$/, "").split("\n");
  // The same, the library's way of padding flow collections: a new line is taken from it with its maps padded as the
  // templates have them ({ type: text }) and its lists not ([due, paid]). A line the two write the same has no flow
  // collection in it (a block of text among them), so it is taken as it is.
  const padded = document.toString({ lineWidth: 0, flowCollectionPadding: true }).replace(/\n$/, "").split("\n");
  const fresh = (j: number) => (padded.length === changed.length && padded[j] !== changed[j] ? unpadLists(padded[j]) : changed[j]);
  return `${sameLines(theirs, changed)
    .map((line) => (line.from === "before" ? mine[line.index] : alignComment(fresh(line.index), mine)))
    .join("\n")}\n`;
}

/** A changed line's comment where it was: at the column of the same comment on one of the original lines. */
function alignComment(line: string, mine: string[]): string {
  const match = / # (.*)$/.exec(line);
  if (!match || /["']/.test(line)) return line;
  const content = line.slice(0, match.index);
  const comment = `# ${match[1]}`;
  const original = mine.find((l) => l.endsWith(comment) && /\s/.test(l.charAt(l.length - comment.length - 1)));
  if (!original) return line;
  const column = original.length - comment.length;
  return content.length < column ? `${content.padEnd(column)}${comment}` : line;
}

/** A line's flow lists without the library's padding ([ due, paid ] to [due, paid]), outside quotes and comments. */
function unpadLists(line: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      out += c;
      if (c === "\\" && quote === '"') out += line[++i] ?? "";
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "#" && (i === 0 || line[i - 1] === " ")) return out + line.slice(i);
    else if (c === "[" && line[i + 1] === " ") {
      out += "[";
      i++;
      continue;
    } else if (c === " " && line[i + 1] === "]") continue;
    out += c;
  }
  return out;
}

function render(document: Document): string {
  return document.toString({ lineWidth: 0, flowCollectionPadding: false });
}

/**
 * The edited document's lines in order: each one the original had (its index there) or a new one (its index in the
 * edited). A longest common subsequence: Apps are hundreds of lines.
 */
function sameLines(before: string[], after: string[]): { from: "before" | "after"; index: number }[] {
  const n = before.length;
  const m = after.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = before[i] === after[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const lines: { from: "before" | "after"; index: number }[] = [];
  let i = 0;
  let j = 0;
  while (j < m) {
    if (i < n && before[i] === after[j]) {
      lines.push({ from: "before", index: i });
      i++;
      j++;
    } else if (i < n && lcs[i + 1][j] >= lcs[i][j + 1]) {
      i++; // a line the edit removed
    } else {
      lines.push({ from: "after", index: j });
      j++;
    }
  }
  return lines;
}

/** Which of the designer's tabs a problem belongs to, by its path. */
export type AppDesignerTab = "app" | "types" | "stages" | "pages";

export function tabOf(path: string): AppDesignerTab {
  const [first, , third] = path.split(".");
  if (first === "pages") return "pages";
  if (first === "types") return third === "stages" ? "stages" : "types";
  return "app";
}

export const AppCheckRequestSchema = z
  .object({
    source: z.string().max(200_000),
    /** The App it is a draft of: its pipelines are compiled against the draft, and what changes is listed. */
    appId: z.uuid().optional(),
    /** M72-T10: the pipelines its buttons run, as picked in the designer, by the name in the text (null: none). */
    bindings: z.object({ pipelines: z.record(z.string().min(1).max(200), z.uuid().nullable()).optional() }).strict().optional(),
  })
  .strict();
export type AppCheckRequest = z.infer<typeof AppCheckRequestSchema>;

/** M35-T1: a draft App checked while edited: its problems, those of its pipelines against it, and what it changes. */
export interface AppCheckView {
  ok: boolean;
  errors: AppIssue[];
  pipelines: { pipelineId: string; name: string; errors: AppIssue[] }[];
  /** What the draft changes against the current version; empty for a new App. */
  changes: string[];
  /** M66-T4: other Apps' uses of its types the draft would no longer fit (a type or field renamed or removed): Save asks first. */
  usedBy: AppUsedByView[];
  /** M72-T7e: what the saved data doesn't allow: Save refuses it. */
  data: AppIssue[];
  /** M72-T10: the pipeline each of its buttons' `run` names is bound to, by id (one bound to none: absent). */
  buttons: Record<string, string>;
  /** M72-T10: what a Save would ask first of the pipelines its buttons run, for a selector each. */
  asked: string[];
}

/** A replaced node keeps the comment on its line. */
export function keepComment(old: unknown, node: unknown): void {
  const from = old as { comment?: string | null } | null | undefined;
  if (from?.comment && node && typeof node === "object") (node as { comment?: string | null }).comment = from.comment;
}
