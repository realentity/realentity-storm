import type { AppDraftConflictView, SaveAppDraftRequest } from "@realentity/storm-shared";
import { ApiError } from "./api";

/** What the user has said yes to in a Save: only what they were shown. */
export type SaveAnswers = Partial<SaveAppDraftRequest>;

/** M72-T4: their answers, with a yes to what this asks. */
export function agreedTo(answers: SaveAnswers, conflict: AppDraftConflictView): SaveAnswers {
  return {
    ...answers,
    ...(conflict.changedSince.length > 0 ? { overChanges: true } : {}),
    ...(conflict.usedBy.length > 0 ? { breakUses: true } : {}),
    // M72-T6: these as they were shown: a removal or a count that is new since is asked about again.
    ...(conflict.losses.length > 0 ? { losses: conflict.losses } : {}),
  };
}

/**
 * What a draft's Save asks first: what changed in the saved App since the draft began (M72-T2), other Apps' uses it
 * would no longer fit (M72-T4), what it removes and its data loses (M72-T6; the designer's Save and an import ask that
 * too, M72-T7); null: any other error.
 */
export function conflictOf(error: unknown): AppDraftConflictView | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body as Partial<AppDraftConflictView> | null;
  if (!Array.isArray(body?.changedSince)) return null;
  return { message: error.message, changedSince: body.changedSince, usedBy: body.usedBy ?? [], losses: body.losses ?? [] };
}
