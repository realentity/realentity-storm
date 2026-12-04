import { type ReferenceQuestionView } from "@realentity/storm-shared";
import { NotFoundException } from "@nestjs/common";

/** A saved pipeline, as a reference can be bound to it. */
export interface PipelineRow {
  pipelineId: string;
  name: string;
}

/** What the version before held: the names its text gave, and the ids they were bound to (null: from before M39). */
export interface HeldPipelineRefs {
  named: readonly string[];
  refs: Readonly<Record<string, string>> | null;
}

export interface ResolvedPipelineRefs {
  /** Each name in the text that is bound, to its pipeline's id. */
  pipelines: Record<string, string>;
  /** What is asked first (M72-T10): a save with any of them is refused until they are answered. */
  questions: { message: string; question: ReferenceQuestionView }[];
  /** Named, and bound to none: they start nothing. */
  unbound: string[];
}

/**
 * M72-T10 (references by id, never by name): the pipelines a version's text names (a trigger, a flow.later, an App's
 * button), each bound by id. The one chosen in a selector (`chosen`), else the one held, under its name now. A name
 * the held one had before it was renamed, or one that named nothing when it was saved and names a pipeline now, is
 * asked first: nothing binds itself later. A name new in this text is the pipeline it names, when there is one: writing
 * it is the choice. A version from before M39 held its names, so they are found by them.
 */
export function resolvePipelineRefs(
  named: readonly string[],
  held: HeldPipelineRefs | null,
  pipelines: readonly PipelineRow[],
  chosen: Readonly<Record<string, string | null>> = {},
): ResolvedPipelineRefs {
  const resolved: ResolvedPipelineRefs = { pipelines: {}, questions: [], unbound: [] };
  const byId = new Map(pipelines.map((p) => [p.pipelineId, p]));
  const heldIds = Object.entries(held?.refs ?? {}).filter(([, id]) => byId.has(id));
  for (const name of new Set(named)) {
    if (Object.hasOwn(chosen, name)) {
      const id = chosen[name];
      if (id === null) resolved.unbound.push(name);
      else if (byId.has(id)) resolved.pipelines[name] = id;
      else throw new NotFoundException(`The pipeline chosen for "${name}" isn't there`);
      continue;
    }
    const kept = heldIds.find(([, id]) => byId.get(id)!.name === name);
    if (kept) {
      resolved.pipelines[name] = kept[1];
      continue;
    }
    const match = pipelines.find((p) => p.name === name) ?? null;
    const renamed = heldIds.find(([written]) => written === name);
    const before = held !== null && held.refs !== null && held.named.includes(name);
    if (renamed) {
      const now = byId.get(renamed[1])!;
      resolved.questions.push(question(name, now, match, `"${name}" is "${now.name}" now${match ? `, and "${name}" another pipeline` : ""}: choose which it is`));
    } else if (before && match) {
      resolved.questions.push(question(name, null, match, `"${name}" named no pipeline when this was saved, and names one now: choose whether it is the one`));
    } else if (match) {
      resolved.pipelines[name] = match.pipelineId;
    } else {
      resolved.unbound.push(name);
    }
  }
  return resolved;
}

/**
 * M72-T10 (decided 2026-12-04): a save of several at once (Save all, an import) asks nothing: what would be asked is
 * kept as it is held, the one held bound, a name bound to none left so. Each is said in a line, for the version's
 * change summary; the user changes it with the pickers in the editor or the designer.
 */
export function keptAsHeld(resolved: ResolvedPipelineRefs): ResolvedPipelineRefs & { kept: string[] } {
  const kept: string[] = [];
  const pipelines = { ...resolved.pipelines };
  const unbound = [...resolved.unbound];
  for (const { question } of resolved.questions) {
    // A pipeline's question always has the name in the text.
    if (question.text === null) continue;
    if (question.held) {
      pipelines[question.text] = question.held.id;
      kept.push(`"${question.text}" kept as the pipeline it was, "${question.held.name}"`);
    } else {
      unbound.push(question.text);
      kept.push(`"${question.text}" left with no pipeline, as it was: choose it in the editor`);
    }
  }
  return { pipelines, questions: [], unbound, kept };
}

function question(text: string, held: PipelineRow | null, match: PipelineRow | null, message: string) {
  return {
    message,
    question: {
      reference: "pipeline" as const,
      text,
      held: held && { id: held.pipelineId, name: held.name },
      match: match && { id: match.pipelineId, name: match.name },
    },
  };
}

/**
 * M72-T10: what a version binds otherwise than the one before, though its text may be the same (chosen in a selector):
 * one line each, for its change summary. `names`: the pipelines' names now, by id.
 */
export function boundChanges(
  before: Readonly<Record<string, string>> | null | undefined,
  after: Readonly<Record<string, string>>,
  names: Readonly<Record<string, string>>,
): string[] {
  const lines: string[] = [];
  for (const name of new Set([...Object.keys(before ?? {}), ...Object.keys(after)])) {
    const id = after[name];
    if ((before ?? {})[name] === id) continue;
    lines.push(id ? `"${name}" is the pipeline "${names[id] ?? name}"` : `"${name}" is no pipeline`);
  }
  return lines;
}
