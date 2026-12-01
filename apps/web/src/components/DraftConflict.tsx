import type { AppDraftConflictView, DataChoices } from "@realentity/storm-shared";
import { useState } from "react";
import { allChosen, SaveQuestion, yesLabel } from "./SaveQuestion";

/**
 * What a draft's Save asks first (M72-T2, M72-T4): what changed in the saved App since the draft began, and the other
 * Apps' uses it would no longer fit; then what happens to what a removed part holds, where it can be moved (M72-T7);
 * last, what it removes and does to its data (M72-T6). An import asks the last two. Nothing is saved until the user
 * decides. A new question is a new one of these: what was picked isn't kept.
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
  onSave: (picked: DataChoices) => void;
  onKeep: () => void;
  testId: string;
  saveTestId: string;
}>) {
  const changed = conflict.changedSince.length > 0;
  const [picked, setPicked] = useState<DataChoices>({});
  return (
    <div className="alert alert-warning mb-0" data-testid={testId}>
      <div className="fw-bold mb-1">{conflict.message}</div>
      <SaveQuestion conflict={conflict} picked={picked} onPick={setPicked} />
      <div className="btn-list mt-2">
        <button
          type="button"
          className={`btn ${conflict.deletes ? "btn-danger" : "btn-warning"}`}
          disabled={busy || !allChosen(conflict, picked)}
          onClick={() => onSave(picked)}
          data-testid={saveTestId}
        >
          {yesLabel(conflict)}
        </button>
        <button type="button" className="btn" onClick={onKeep}>
          {changed ? "Keep them, don't save" : "Don't save"}
        </button>
      </div>
    </div>
  );
}
