import { type ChatMessage } from "@realentity/storm-llm";
import { type BuilderStepView } from "@realentity/storm-shared";

const ABOUT_CHARS = 120;

/**
 * M72-T9: the tools an answer used, in order, each with what it named and whether it failed: shown folded under the
 * answer. What it named is the first of: the part (or the part made, by its name), the App (by its acronym) or the
 * example, the step types, the parts built (by their acronyms), the run (and its step), and otherwise its one-line summary.
 */
export function stepsOf(transcript: ChatMessage[]): BuilderStepView[] {
  const failed = new Set<string>();
  for (const message of transcript) {
    for (const block of message.content) {
      if (block.type === "tool_result" && block.is_error === true && typeof block.tool_use_id === "string") failed.add(block.tool_use_id);
    }
  }
  // Only the builder's messages have tool uses; the user's have their results.
  return transcript.flatMap((message) =>
    message.content.flatMap((block) =>
      block.type === "tool_use" && typeof block.name === "string"
        ? [{ tool: block.name, about: aboutOf(block.input), failed: typeof block.id === "string" && failed.has(block.id) }]
        : [],
    ),
  );
}

function aboutOf(input: unknown): string {
  const about = namedIn(input);
  return about.length > ABOUT_CHARS ? `${about.slice(0, ABOUT_CHARS - 1)}…` : about;
}

function namedIn(input: unknown): string {
  if (!isRecord(input)) return "";
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  if (text(input.part)) return text(input.part);
  if (isRecord(input.part) && text(input.part.name)) return text(input.part.name);
  if (text(input.name)) return text(input.name);
  // M74-T7b: read_app's App, by its acronym.
  if (text(input.app)) return text(input.app);
  if (text(input.id)) return text(input.id);
  if (Array.isArray(input.types)) return input.types.map(text).filter(Boolean).join(", ");
  if (Array.isArray(input.parts))
    return input.parts
      .map((p) => (isRecord(p) ? text(p.acronym) : ""))
      .filter(Boolean)
      .join(", ");
  if (text(input.runId)) return [text(input.runId), text(input.stepKey)].filter(Boolean).join(", step ");
  return text(input.summary);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
