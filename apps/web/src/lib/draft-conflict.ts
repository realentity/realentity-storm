import type { AppDraftConflictView } from "@realentity/storm-shared";
import { ApiError } from "./api";

/**
 * M72-T2: a draft's Save refused because the saved App changed since the draft began, with what changed there; null:
 * any other error.
 */
export function conflictOf(error: unknown): AppDraftConflictView | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body as Partial<AppDraftConflictView> | null;
  return Array.isArray(body?.changedSince) ? { message: error.message, changedSince: body.changedSince } : null;
}
