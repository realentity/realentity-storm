import type { AppDraftConflictView } from "@realentity/storm-shared";
import { LossList } from "./LossList";
import { UsedByList } from "./UsedByList";

/**
 * What a draft's Save asks first (M72-T2, M72-T4): what changed in the saved App since the draft began, and the other
 * Apps' uses it would no longer fit; then, on its own, what it removes and its data loses (M72-T6), which is all an
 * import asks (M72-T7). Nothing is saved until the user decides.
 */
export function DraftConflict({
  conflict,
  busy,
  onSave,
  onKeep,
  testId,
  saveTestId,
}: Readonly<{
  conflict: AppDraftConflictView;
  busy: boolean;
  onSave: () => void;
  onKeep: () => void;
  testId: string;
  saveTestId: string;
}>) {
  const changed = conflict.changedSince.length > 0;
  return (
    <div className="alert alert-warning mb-0" data-testid={testId}>
      <div className="fw-bold mb-1">{conflict.message}</div>
      {changed && (
        <ul className="small mb-2 ps-3">
          {conflict.changedSince.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      )}
      {conflict.usedBy.length > 0 && <UsedByList usedBy={conflict.usedBy} />}
      {conflict.losses.length > 0 && <LossList losses={conflict.losses} />}
      <div className="btn-list mt-2">
        <button type="button" className="btn btn-warning" disabled={busy} onClick={onSave} data-testid={saveTestId}>
          {changed ? "Save over them" : "Save anyway"}
        </button>
        <button type="button" className="btn" onClick={onKeep}>
          {changed ? "Keep them, don't save" : "Don't save"}
        </button>
      </div>
    </div>
  );
}
