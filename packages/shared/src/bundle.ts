import { parse } from "yaml";
import { z } from "zod";
import { AcronymSchema, type AppIssue } from "./app";
import { ExampleNeedSchema, type ExampleNeed } from "./examples";

/**
 * M35-T5: Apps and pipelines as YAML files to import and export. One file may hold several documents (`---` between
 * them): an App and the pipelines that name it, or pipelines alone. Each document is kept as written, comments and
 * all; an App's comments survive the round trip (its version keeps its YAML), a pipeline's don't (only its compiled
 * definition is kept).
 */

export interface BundleDocument {
  kind: "app" | "pipeline" | "unknown";
  /** The document as written. */
  source: string;
  /** Its title (M74-T2c1: `title:`, else `name:`), when it has one. */
  name?: string;
  /** Its first line in the file: a problem's line in the document is this plus its own, less one. */
  line: number;
  /** A pipeline read from one structured file: its key there. */
  key?: string;
  /** Read from one structured file: a problem's line there, by its path. */
  lineOf?: (path: string) => number | undefined;
}

/** The documents of a file, split at the lines that are `---`; an App is the one with types, a pipeline has steps. */
export function splitBundle(text: string): BundleDocument[] {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const documents: BundleDocument[] = [];
  let start = 0;
  const close = (end: number) => {
    const source = lines.slice(start, end).join("\n");
    if (hasContent(source)) {
      documents.push({ ...classify(source), source: `${source.replace(/\n+$/, "")}\n`, line: start + 1 });
    }
  };
  lines.forEach((line, i) => {
    if (/^---\s*$/.test(line)) {
      close(i);
      start = i + 1;
    }
  });
  close(lines.length);
  return documents;
}

function hasContent(source: string): boolean {
  return source.split("\n").some((l) => l.trim() !== "" && !l.trim().startsWith("#"));
}

function classify(source: string): Pick<BundleDocument, "kind" | "name"> {
  let parsed: unknown;
  try {
    parsed = parse(source);
  } catch {
    return { kind: "unknown" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "unknown" };
  const value = parsed as Record<string, unknown>;
  const titled = value.title ?? value.name;
  const name = typeof titled === "string" ? titled : undefined;
  if ("types" in value) return { kind: "app", name };
  if ("steps" in value) return { kind: "pipeline", name };
  return { kind: "unknown", name };
}

/** An App's YAML, then its pipelines', as one file. */
export function joinBundle(sources: string[]): string {
  return sources.map(oneTrailingNewline).join("---\n");
}

/** Trailing newlines made one, without a regular expression (a long run of them stays linear). */
function oneTrailingNewline(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "\n") end -= 1;
  return end < text.length ? `${text.slice(0, end)}\n` : text;
}

/** What is there already by name: `update` gives it its next version, `copy` installs the file under free names. */
export const BUNDLE_MODES = ["update", "copy"] as const;
export type BundleMode = (typeof BUNDLE_MODES)[number];

export const BundleRequestSchema = z
  .object({
    text: z.string().min(1).max(500_000),
    /** Asked for when some of the file is there already; a save without it is then refused. */
    mode: z.enum(BUNDLE_MODES).optional(),
    /** M40-T2: installed from an example: kept with its App, for its checklist (M40-T3). */
    example: z
      .object({ id: z.string().min(1).max(60), needs: z.array(ExampleNeedSchema).max(10) })
      .strict()
      .optional(),
    /** M74-T3: a copy's App under this acronym, the user's choice (else the one proposed: free among theirs). */
    acronym: AcronymSchema.optional(),
  })
  .strict()
  .refine((r) => r.acronym === undefined || r.mode === "copy", { path: ["acronym"], message: "an acronym is chosen for a copy" });
export type BundleRequest = z.infer<typeof BundleRequestSchema>;

/**
 * M82-T3: a file checked as Import would take it, for the Design right: its text, and the choice Import asks for when
 * some of it is there already (update, or a copy under an acronym). Nothing saved.
 */
export const DesignCheckSchema = z
  .object({
    text: z.string().min(1).max(500_000).describe("The App file (or pipelines), as Import YAML reads it"),
    mode: z.enum(BUNDLE_MODES).optional().describe("When some of it is there already: update it, or install a copy"),
    acronym: AcronymSchema.optional().describe("A copy's App under this acronym"),
  })
  .strict()
  .refine((r) => r.acronym === undefined || r.mode === "copy", { path: ["acronym"], message: "an acronym is chosen for a copy" });
export type DesignCheckRequest = z.infer<typeof DesignCheckSchema>;

/** What an imported document would do: new, a next version (with what changes), nothing (the same), or its problems. */
export interface BundleItemView {
  kind: "app" | "pipeline";
  name: string;
  /** The App or pipeline of that name already there: its next version; else a new one. */
  id: string | null;
  action: "create" | "update" | "same";
  /** M74-T3: its acronym as it is saved (a copy's App: the one proposed, or chosen); null: the document has problems. */
  acronym: string | null;
  changes: string[];
  errors: AppIssue[];
}

/**
 * M74-T3: what the file names outside itself, looked up among the user's by acronym: another App's pipeline
 * (`app/pipeline`), another App's type a use reads (`app/Type`). Saved, each is bound to what it
 * is shown with, by id; one that names none of the user's is bound to nothing (it starts nothing, it reads nothing).
 */
export interface BundleOutsideView {
  kind: "pipeline" | "type";
  /** As the file writes it: `bills/pay`, `pay`; a use's: `bills/Bill`. */
  ref: string;
  /** Who names it: the App or pipeline of the file, by title. */
  from: string;
  /** What it names: its id (a type's: its App's) and how people see it ("Bills · Pay"); null: none of the user's. */
  found: { id: string; title: string } | null;
}

export interface BundleCheckView {
  ok: boolean;
  /** About the file as a whole (two Apps, a document that is neither, YAML errors). */
  errors: AppIssue[];
  items: BundleItemView[];
  /** Pipelines already there that name the App and aren't in the file, and that it would break. */
  broken: { pipelineId: string; name: string; errors: AppIssue[] }[];
  /** M74-T3: what it names outside itself, as found now: shown before Import, bound so by it. */
  outside: BundleOutsideView[];
}

/**
 * Row 50: what an App installed from an example keeps of it (`Apps.example`): the example's id and needs (M40-T2),
 * and, since row 50, a fingerprint of its file and which pipeline each of its pipelines became (by its key in the
 * file), by id.
 */
export interface AppExampleRecord {
  id: string;
  needs: ExampleNeed[];
  fingerprint?: string;
  pipelines?: Record<string, string>;
}

/** Row 50: the example an App was installed from, on its page. */
export interface AppExampleView {
  id: string;
  name: string;
  /** Storm's example changed since it was installed or last updated from it; null: not known (installed before). */
  newer: boolean | null;
}

/** Row 50: an App updated from its example, checked as an import is, with what the update leaves as it is. */
export interface ExampleUpdateCheckView extends BundleCheckView {
  example: { id: string; name: string };
  /** The App's pipelines the example no longer has: kept as they are (delete one on its page). */
  kept: { pipelineId: string; name: string }[];
  /** The example's pipelines whose installed one was deleted since: not added back. */
  skipped: string[];
}

export interface BundleExportView {
  filename: string;
  text: string;
}
