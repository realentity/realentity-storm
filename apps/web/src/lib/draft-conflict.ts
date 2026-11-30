import type { AppDraftConflictView, DataChoices, SaveAppDraftRequest } from "@realentity/storm-shared";
import { ApiError } from "./api";

/** What the user has said yes to in a Save: only what they were shown. */
export type SaveAnswers = Partial<SaveAppDraftRequest>;

/** M72-T4: their answers, with a yes to what this asks, and what they chose (M72-T7). */
export function agreedTo(answers: SaveAnswers, conflict: AppDraftConflictView, picked: DataChoices = {}): SaveAnswers {
  return {
    ...answers,
    ...(conflict.changedSince.length > 0 ? { overChanges: true } : {}),
    ...(conflict.usedBy.length > 0 ? { breakUses: true } : {}),
    ...(conflict.choices.length > 0 ? { choices: { ...answers.choices, ...picked } } : {}),
    // M72-T6: these as they were shown: a removal or a count that is new since is asked about again.
    ...(conflict.losses.length > 0 ? { losses: conflict.losses } : {}),
  };
}

/**
 * What a draft's Save asks first: what changed in the saved App since the draft began (M72-T2), other Apps' uses it
 * would no longer fit (M72-T4), what is to be chosen for what it removes (M72-T7), what it removes and its data loses
 * (M72-T6); the designer's Save and an import ask the last two. Null: any other error.
 */
export function conflictOf(error: unknown): AppDraftConflictView | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body as Partial<AppDraftConflictView> | null;
  if (!Array.isArray(body?.changedSince)) return null;
  return { message: error.message, changedSince: body.changedSince, usedBy: body.usedBy ?? [], choices: body.choices ?? [], losses: body.losses ?? [], deletes: body.deletes ?? false };
}
