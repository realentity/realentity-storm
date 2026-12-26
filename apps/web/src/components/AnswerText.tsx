import { lazy, Suspense } from "react";

// M72-T9: the Markdown renderer is loaded with the first answer shown, not with the app.
const Markdown = lazy(() => import("./Markdown"));

/** The builder's answer: as Markdown once its renderer is loaded, as plain text until then. */
export function AnswerText({ text }: Readonly<{ text: string }>) {
  return (
    <div data-testid="builder-answer-text">
      <Suspense fallback={<div className="text-pre-line">{text}</div>}>
        <Markdown text={text} />
      </Suspense>
    </div>
  );
}
