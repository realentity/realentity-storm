import { z } from "zod";
import { AgreedLossesSchema, DataChoicesSchema, type AppUsedByView, type DataChoiceView } from "./app";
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
  /** M72-T7: what it was restored from and what that leaves out; null: it wasn't. */
  restored: string | null;
  pipelineSources: { name: string; source: string; isNew: boolean }[];
}

/**
 * What Save asks first, so the user decides: what changed in the saved App or its pipelines since the draft began (the
 * designer, an import), which the draft would replace; and other Apps' uses it would no longer fit (M72-T4). Once those
 * are answered, on its own: what it removes, and what the saved entities lose by it (M72-T6); the designer's Save and
 * an import ask that one too (M72-T7). Before it, what it can't say without the user: whether what is removed holds is
 * moved or deleted.
 */
export interface AppDraftConflictView {
  message: string;
  changedSince: string[];
  usedBy: AppUsedByView[];
  /** M72-T7: to choose first; there are no `losses` then. */
  choices: DataChoiceView[];
  losses: string[];
  /** M72-T7: `losses` delete something. */
  deletes: boolean;
}

export const SaveAppDraftSchema = z
  .object({
    /** The user saw what changed since the draft began, and saves it over that. */
    overChanges: z.boolean().default(false),
    /** M72-T4: the user saw which other Apps' uses it would no longer fit, and saves it anyway. */
    breakUses: z.boolean().default(false),
    losses: AgreedLossesSchema,
    choices: DataChoicesSchema,
  })
  .strict();
export type SaveAppDraftRequest = z.infer<typeof SaveAppDraftSchema>;

/** A change made by hand (the designer): the App as written, the draft's next version. */
export const AddAppDraftVersionSchema = z.object({ source: z.string().min(1).max(200_000) }).strict();
export type AddAppDraftVersionRequest = z.infer<typeof AddAppDraftVersionSchema>;
