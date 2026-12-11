import { readPipelineRef, type ReferenceQuestionView } from "@realentity/storm-shared";
import { NotFoundException } from "@nestjs/common";

/** A saved pipeline, as a reference can be bound to it. */
export interface PipelineRow {
  pipelineId: string;
  /** Its title, what people read. */
  name: string;
  acronym: string;
  appId: string | null;
}

/** What the version before held: the references its text gave, and the ids they were bound to. */
export interface HeldPipelineRefs {
  named: readonly string[];
  refs: Readonly<Record<string, string>>;
}

/** M74-T2c2: where a text's references are read: the App it is in (null: none), and the user's Apps by acronym. */
export interface RefScope {
  appId: string | null;
  apps: ReadonlyMap<string, string>;
}

export interface ResolvedPipelineRefs {
  /** Each reference in the text that is bound, to its pipeline's id. */
  pipelines: Record<string, string>;
  /** What is asked first (M72-T10): a save with any of them is refused until they are answered. */
  questions: { message: string; question: ReferenceQuestionView }[];
  /** Named, and bound to none: they start nothing. */
  unbound: string[];
}

/**
 * M74-T2c2: the pipeline a reference names: `app/pipeline` by the App's acronym and its own; bare, its App's (in `scope`)
 * of that acronym, else one of no App's. Null: none.
 */
export function pipelineNamed(text: string, scope: RefScope, pipelines: readonly PipelineRow[]): PipelineRow | null {
  const ref = readPipelineRef(text);
  if (!ref) return null;
  const inApp = (appId: string | null) => pipelines.find((p) => p.appId === appId && p.acronym === ref.acronym) ?? null;
  if (ref.app !== null) {
    const appId = scope.apps.get(ref.app);
    return appId ? inApp(appId) : null;
  }
  return (scope.appId ? inApp(scope.appId) : null) ?? inApp(null);
}

/**
 * M72-T10 (references by id): the pipelines a version's text names (a trigger, a flow.later, an App's button), each
 * bound by id. The one chosen in a selector (`chosen`), else the one held. M74-T2c2: a reference is an acronym, which
 * never changes, so the one held is the one it named; one that named nothing when it was saved and names a pipeline now
 * is asked first: nothing binds itself later. A reference new in this text is the pipeline it names, when there is one:
 * writing it is the choice.
 */
export function resolvePipelineRefs(
  named: readonly string[],
  held: HeldPipelineRefs | null,
  pipelines: readonly PipelineRow[],
  scope: RefScope,
  chosen: Readonly<Record<string, string | null>> = {},
): ResolvedPipelineRefs {
  const resolved: ResolvedPipelineRefs = { pipelines: {}, questions: [], unbound: [] };
  const byId = new Map(pipelines.map((p) => [p.pipelineId, p]));
  for (const name of new Set(named)) {
    if (Object.hasOwn(chosen, name)) {
      const id = chosen[name];
      if (id === null) resolved.unbound.push(name);
      else if (byId.has(id)) resolved.pipelines[name] = id;
      else throw new NotFoundException(`The pipeline chosen for "${name}" isn't there`);
      continue;
    }
    const kept = held && Object.hasOwn(held.refs, name) ? held.refs[name] : undefined;
    if (kept && byId.has(kept)) {
      resolved.pipelines[name] = kept;
      continue;
    }
    const match = pipelineNamed(name, scope, pipelines);
    if (match && held?.named.includes(name)) {
      resolved.questions.push({
        message: `"${name}" named no pipeline when this was saved, and names one now: choose whether it is the one`,
        question: { reference: "pipeline", text: name, held: null, match: { id: match.pipelineId, name: match.name } },
      });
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
 * kept as it is held: a reference bound to none left so. Each is said in a line, for the version's
 * change summary; the user changes it with the pickers in the editor or the designer.
 */
export function keptAsHeld(resolved: ResolvedPipelineRefs): ResolvedPipelineRefs & { kept: string[] } {
  const kept: string[] = [];
  const pipelines = { ...resolved.pipelines };
  const unbound = [...resolved.unbound];
  // M74-T2c2: what is asked is only ever one that named none when it was saved, and names one now.
  for (const { question } of resolved.questions) {
    if (question.text === null) continue;
    unbound.push(question.text);
    kept.push(`"${question.text}" left with no pipeline, as it was: choose it in the editor`);
  }
  return { pipelines, questions: [], unbound, kept };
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
