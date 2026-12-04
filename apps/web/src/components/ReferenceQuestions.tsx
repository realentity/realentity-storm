import type { ReferenceConflictView } from "@realentity/storm-shared";
import { useState } from "react";
import { askedAbout, choicesOf, keyOf } from "../lib/reference-conflict";

/**
 * M72-T10 (references by id): what a save or a dry run asks first, a selector each, as the 409 said it: the one held,
 * the one the text names now, or none. Nothing binds itself: what is chosen goes on with the next try, by id.
 */
export function ReferenceQuestions({
  conflict,
  busy,
  action,
  onAnswer,
  onCancel,
}: Readonly<{
  conflict: ReferenceConflictView;
  busy: boolean;
  /** What the button does once each is chosen ("Save", "Dry run"). */
  action: string;
  onAnswer: (answers: Record<string, string | null>) => void;
  onCancel: () => void;
}>) {
  const [answers, setAnswers] = useState<Record<string, string | null>>({});
  const answered = conflict.questions.every((q) => Object.hasOwn(answers, keyOf(q)));
  return (
    <div className="alert alert-warning mb-0" data-testid="reference-questions">
      <div className="fw-bold mb-2">{conflict.message}</div>
      {conflict.questions.map((question) => {
        const key = keyOf(question);
        return (
          <fieldset key={key} className="mb-2" data-testid="reference-question">
            <legend className="fs-5 fw-bold mb-1">{askedAbout(question)}</legend>
            {choicesOf(question).map((choice) => (
              <label key={choice.value ?? "none"} className="form-check mb-1">
                <input
                  type="radio"
                  className="form-check-input"
                  name={key}
                  checked={Object.hasOwn(answers, key) && answers[key] === choice.value}
                  onChange={() => setAnswers((a) => ({ ...a, [key]: choice.value }))}
                />
                <span className="form-check-label">{choice.label}</span>
              </label>
            ))}
          </fieldset>
        );
      })}
      <div className="btn-list mt-2">
        <button type="button" className="btn btn-warning" disabled={busy || !answered} onClick={() => onAnswer(answers)} data-testid="reference-answer">
          {action} with these
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Don't {action.toLowerCase()}
        </button>
      </div>
    </div>
  );
}
