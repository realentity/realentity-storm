import { z } from "zod";
import { type AppIssue } from "./app";

/**
 * M72-T7: what an App can be restored to: a save point (the versions of the App and its pipelines that belong
 * together), or a version from before there were save points, of the App only: which pipelines belonged to it then
 * isn't known, and isn't guessed.
 */
export interface RestorePointView {
  /** Null: from before there were save points, the App only. */
  savePointId: string | null;
  /** The App's version. */
  version: number;
  dateCreated: string;
  /** What was saved then; a first save point has all that is in it. */
  changes: string[];
}

export interface RestoreListView {
  /** The latest first. */
  points: RestorePointView[];
  total: number;
}

/** What restoring it would change, as it is now; nothing is saved until the draft is. */
export interface RestorePreviewView {
  savePointId: string | null;
  version: number;
  dateCreated: string;
  /** What changes in the App; none: it stays as it is. */
  app: string[];
  /** M72-T7e: what the saved data doesn't allow of that: Save all would refuse it. */
  data: AppIssue[];
  /** Its pipelines that differ now, by their names now. */
  pipelines: { name: string; changes: string[] }[];
  /** Its pipelines then that can't be restored, by their last known names. */
  deleted: string[];
  /** Its pipelines then that are in another App now, or in none (null): they stay there. */
  moved: { name: string; app: string | null }[];
  /** The App's pipelines now that weren't in it then: they stay as they are. None is said when only the App is restored. */
  newer: string[];
  /** What it starts that was deleted since, where another pipeline has that name now: that one would be started. */
  others: string[];
  /** The App's open draft: to be saved or discarded first. */
  openDraftId: string | null;
}

/** Which one: a save point, or a version of the App from before there were any. */
export const RestoreRequestSchema = z.union([
  z.object({ savePointId: z.uuid() }).strict(),
  z.object({ version: z.number().int().min(1) }).strict(),
]);
export type RestoreRequest = z.infer<typeof RestoreRequestSchema>;

export const RestoreListQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type RestoreListQuery = z.infer<typeof RestoreListQuerySchema>;
