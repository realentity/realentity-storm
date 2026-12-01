import type { AppDraftConflictView, DataChoices, DataChoiceView } from "@realentity/storm-shared";
import { LossList } from "./LossList";
import { UsedByList } from "./UsedByList";

/** M72-T7: the button that says yes: what it does, when something is deleted. */
export function yesLabel(conflict: AppDraftConflictView): string {
  if (conflict.changedSince.length > 0) return "Save over them";
  if (conflict.choices.length > 0) return "Continue";
  return conflict.deletes ? "Delete permanently and save" : "Save anyway";
}

/** M72-T7: whether each choice is made: nothing is chosen for the user. */
export function allChosen(conflict: AppDraftConflictView, picked: DataChoices): boolean {
  return conflict.choices.every((choice) => Object.hasOwn(picked, choice.id));
}

/**
 * What a save of an App asks (M72): what changed in the App meanwhile, other Apps' uses it would no longer fit, what is
 * to be chosen for what it removes (M72-T7), and what it removes and does to saved data.
 */
export function SaveQuestion({
  conflict,
  picked,
  onPick,
}: Readonly<{ conflict: AppDraftConflictView; picked: DataChoices; onPick: (picked: DataChoices) => void }>) {
  return (
    <>
      {conflict.changedSince.length > 0 && (
        <ul className="small mb-2 ps-3">
          {conflict.changedSince.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      )}
      {conflict.usedBy.length > 0 && <UsedByList usedBy={conflict.usedBy} />}
      {conflict.choices.map((choice) => (
        <Choice key={choice.id} choice={choice} picked={picked} onPick={(to) => onPick({ ...picked, [choice.id]: to })} />
      ))}
      {conflict.losses.length > 0 && <LossList losses={conflict.losses} />}
      {conflict.deletes && (
        <div className="small mt-2" data-testid="deletes-note">
          <strong>Deleted data can't be recovered without a database backup.</strong> Copies in run history, chats and backups aren't deleted.
        </div>
      )}
    </>
  );
}

function Choice({ choice, picked, onPick }: Readonly<{ choice: DataChoiceView; picked: DataChoices; onPick: (to: string | null) => void }>) {
  const answer = Object.hasOwn(picked, choice.id) ? picked[choice.id] : undefined;
  if (!choice.canDelete) {
    return (
      <label className="d-block mb-2" data-testid="data-choice">
        <span className="d-block small">{choice.line}</span>
        <select className="form-select form-select-sm mt-1" value={answer ?? ""} onChange={(e) => onPick(e.target.value)} aria-label={`${choice.line}: move them to`}>
          <option value="" disabled>
            Move them to: choose a stage
          </option>
          {choice.to.map((to) => (
            <option key={to.value} value={to.value}>
              {to.label}
            </option>
          ))}
        </select>
      </label>
    );
  }
  // Each takes one removed type's or field's only; a label says its type too, as fields of two may share a name.
  const taken = (label: string) => Object.entries(picked).some(([id, to]) => id !== choice.id && to !== null && labelOf(id, to) === label);
  const radio = (to: string | null, label: string, disabled = false) => (
    <label className="form-check mb-0" key={label}>
      <input type="radio" className="form-check-input" name={choice.id} checked={answer === to} disabled={disabled} onChange={() => onPick(to)} />
      <span className="form-check-label">{label}</span>
    </label>
  );
  return (
    <fieldset className="mb-2" data-testid="data-choice">
      <legend className="small mb-1 fs-5">{choice.line}</legend>
      {choice.to.map((to) => radio(to.value, `Move ${choice.them} to ${to.label}`, taken(to.label)))}
      {radio(null, "Delete them permanently")}
    </fieldset>
  );
}

/** Where an answer moves something, as its choice's label says it: a field's with its type ("Bill.vat" to "tax": "Bill.tax"). */
function labelOf(id: string, to: string): string {
  if (id.startsWith("type ")) return to;
  const field = /^([A-Za-z0-9]+)\./.exec(id);
  // A stage may take more than one.
  return field ? `${field[1]}.${to}` : "";
}
