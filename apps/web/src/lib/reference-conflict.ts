import type { ReferenceBindings, ReferenceConflictView, ReferenceQuestionView } from "@realentity/storm-shared";
import { ApiError } from "./api";

/**
 * M72-T10 (references by id): what a save or a dry run asks first (409), a selector each: the App a pipeline is in,
 * the pipelines a text names. Null: any other error.
 */
export function referenceConflictOf(error: unknown): ReferenceConflictView | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body as Partial<ReferenceConflictView> | null;
  if (!Array.isArray(body?.questions) || body.questions.length === 0) return null;
  return { message: error.message, questions: body.questions };
}

/** One answer: an App's or a pipeline's id, or null for none. */
export interface ReferenceChoice {
  value: string | null;
  label: string;
}

/**
 * What a question can be answered with: the one held, the one the text names now, or, for a pipeline, none (M77-T3c2:
 * every pipeline is in an App, so an App is never none).
 */
export function choicesOf(question: ReferenceQuestionView): ReferenceChoice[] {
  const what = question.reference === "app" ? "App" : "pipeline";
  const choices: ReferenceChoice[] = [];
  if (question.held) {
    choices.push({ value: question.held.id, label: question.reference === "app" ? `"${question.held.name}", the App it is in` : `"${question.held.name}", the one it was` });
  }
  if (question.match && question.match.id !== question.held?.id) {
    choices.push({ value: question.match.id, label: `"${question.match.name}", the ${what} it names` });
  }
  if (question.reference !== "app") choices.push({ value: null, label: "No pipeline: it starts none until one is chosen" });
  return choices;
}

/** What a question asks about, for its label. */
export function askedAbout(question: ReferenceQuestionView): string {
  if (question.reference === "app") return question.text === null ? "Its App (the text names none)" : `Its App (the text names "${question.text}")`;
  return `"${question.text}"`;
}

/** A question's key among the answers: the App's, or the name in the text. */
export function keyOf(question: ReferenceQuestionView): string {
  return question.reference === "app" ? "app" : `pipeline:${question.text ?? ""}`;
}

/**
 * M72-T10: what the user chose in a selector (a 409's question, or a picker on the cards), by id: the App for what the
 * text names as its App, each pipeline for the name in the text. A choice holds while the text names the same; it goes
 * with each save, dry run and check.
 */
export interface Picked {
  app?: { text: string | null; id: string | null };
  pipelines: Record<string, string | null>;
}

export const NOTHING_PICKED: Picked = { pipelines: {} };

/** The answers to a 409's questions, added to what was picked before. */
export function withAnswers(picked: Picked, questions: readonly ReferenceQuestionView[], answers: Readonly<Record<string, string | null>>): Picked {
  const next: Picked = { ...picked, pipelines: { ...picked.pipelines } };
  for (const question of questions) {
    const key = keyOf(question);
    if (!Object.hasOwn(answers, key)) continue;
    if (question.reference === "app") next.app = { text: question.text, id: answers[key] };
    else if (question.text !== null) next.pipelines[question.text] = answers[key];
  }
  return next;
}

/** What was picked, as the api takes it (`bindings`), for a text naming `app` as its App (null: none); undefined: nothing. */
export function bindingsFor(picked: Picked, app: string | null): ReferenceBindings | undefined {
  const bindings: ReferenceBindings = {
    ...(picked.app && picked.app.text === app ? { app: picked.app.id } : {}),
    ...(Object.keys(picked.pipelines).length > 0 ? { pipelines: picked.pipelines } : {}),
  };
  return Object.keys(bindings).length > 0 ? bindings : undefined;
}
