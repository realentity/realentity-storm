import { z } from "zod";
import type { CompiledDefinition } from "./pipeline";

/**
 * M72-T2: an App's draft, what was changed and not saved yet: one open draft per App (a saved App's, or a new App's by
 * its name), every change a version of it. Save applies its latest version whole; saved or discarded, it is kept.
 */
export type AppDraftStatus = "open" | "saved" | "discarded";

/** A pipeline of the draft, whole: new (no base), or a change of the saved version it started from. */
export interface DraftPipeline {
  definition: CompiledDefinition;
  baseVersionId: string | null;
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
  pipelineSources: { name: string; source: string; isNew: boolean }[];
}

/**
 * Save asked while the saved App or one of its pipelines changed since the draft began (the designer, an import):
 * what changed there, so the user decides whether the draft replaces it.
 */
export interface AppDraftConflictView {
  message: string;
  changedSince: string[];
}

export const SaveAppDraftSchema = z
  .object({
    /** The user saw what changed since the draft began, and saves it over that. */
    overChanges: z.boolean().default(false),
  })
  .strict();
export type SaveAppDraftRequest = z.infer<typeof SaveAppDraftSchema>;

/** A change made by hand (the designer): the App as written, the draft's next version. */
export const AddAppDraftVersionSchema = z.object({ source: z.string().min(1).max(200_000) }).strict();
export type AddAppDraftVersionRequest = z.infer<typeof AddAppDraftVersionSchema>;
