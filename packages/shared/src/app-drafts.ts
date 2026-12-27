import { z } from "zod";
import { type AppUsedByView } from "./app";
import type { CompiledDefinition } from "./pipeline";

/**
 * M72-T2: an App's draft, what was changed and not saved yet: one open draft per saved App, a new App's its chat's,
 * every change a version of it. Save applies its latest version whole; saved or discarded, it is kept.
 */
export type AppDraftStatus = "open" | "saved" | "discarded";

/**
 * A pipeline of the draft, whole: new (no base), or a change of the saved version it started from. M72-T10: the saved
 * pipeline it changes by its id, whatever it is called in the draft (missing before: that of its base version).
 */
export interface DraftPipeline {
  definition: CompiledDefinition;
  baseVersionId: string | null;
  pipelineId?: string | null;
}

/**
 * M72-T10: what a change of an App is a version of, by id, never by its name: a rename keeps it, and another App's
 * name is never taken for it. M74-T7b: its pipelines by their acronyms, which a rename doesn't change.
 */
export interface AppDraftIds {
  /** The saved App it changes; null: a new App. */
  appId: string | null;
  /** The open draft it is the next version of; null: a draft begins. */
  draftId: string | null;
  /** Its pipelines that change saved ones: their acronyms, to the saved pipelines' ids. */
  pipelines: Record<string, string>;
}

export interface AppDraftSummaryView {
  draftId: string;
  name: string;
  /** The saved App it changes; null: a new App. */
  appId: string | null;
  status: AppDraftStatus;
  /** Its latest version's number. */
  version: number;
  /** Its pipelines that are new or changed, by name. */
  pipelines: string[];
  /** The chats working on it, the latest first. */
  chatIds: string[];
  dateUpdated: string;
}

export interface AppDraftView extends AppDraftSummaryView {
  /** The App as written in its latest version. */
  source: string;
  summary: string | null;
  /** M72-T7: what it was restored from and what that leaves out; null: it wasn't. */
  restored: string | null;
  pipelineSources: { name: string; source: string; isNew: boolean }[];
}

/**
 * What Save asks first, so the user decides: what changed in the saved App or its pipelines since the draft began (the
 * designer, an import), which the draft would replace; and other Apps' uses it would no longer fit (M72-T4).
 */
export interface AppDraftConflictView {
  message: string;
  changedSince: string[];
  usedBy: AppUsedByView[];
}

export const SaveAppDraftSchema = z
  .object({
    /** The user saw what changed since the draft began, and saves it over that. */
    overChanges: z.boolean().default(false),
    /** M72-T4: the user saw which other Apps' uses it would no longer fit, and saves it anyway. */
    breakUses: z.boolean().default(false),
  })
  .strict();
export type SaveAppDraftRequest = z.infer<typeof SaveAppDraftSchema>;

/** A change made by hand (the designer): the App as written, the draft's next version. */
export const AddAppDraftVersionSchema = z.object({ source: z.string().min(1).max(200_000) }).strict();
export type AddAppDraftVersionRequest = z.infer<typeof AddAppDraftVersionSchema>;
