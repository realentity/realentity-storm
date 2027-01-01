import { type ChatBlock, type ChatRequest, type ChatResponse, type LlmChat, type LlmUsage } from "@realentity/storm-llm";
import { acronymFromTitle } from "@realentity/storm-shared";
import { isMap, parse, parseDocument, stringify } from "yaml";
import { type SavedRun, type SavedTurn } from "./builder.eval";

const USAGE: LlmUsage = { models: ["claude-opus-5-5"], calls: 1, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 };

/**
 * M72-T10: the builder's model answering as a recording did, through the engine as a chat runs it: for each of the
 * user's messages, the next recorded answer's plan (state_plan) and proposals (create_part, the App first, each part
 * written whole), then its text once the tools have answered. What the engine says back (a refusal, the check's
 * errors) gets the text again: a recording that no longer goes through comes out as a case that fails.
 */
export class RecordedChat implements LlmChat {
  private turn = -1;
  private ids = 0;
  /**
   * M72-T10: what earlier answers proposed: a later one writes them again (`changes`), the rest are new. M74-T7b: by
   * their acronyms, which a rename keeps.
   */
  private app: string | null = null;
  private readonly pipelines = new Set<string>();
  /** M74-T7d: the chat's App as it was (<current_app>), then as the last answer wrote it. */
  private was: string | null = null;

  constructor(private readonly run: SavedRun) {}

  send(request: ChatRequest): Promise<ChatResponse> {
    const last = request.messages.at(-1)?.content ?? [];
    const results = last.some((b) => b.type === "tool_result");
    const said = last.map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
    // A message of the user's, not the tools' answers nor Storm's check of what was changed: the next recorded answer.
    const fromUser = !results && !said.startsWith("<check>");
    if (fromUser) {
      this.turn++;
      this.learn(said);
    }
    const turn = this.run.turns[this.turn] as SavedTurn | undefined;
    const uses = fromUser && turn ? this.uses(turn) : [];
    if (uses.length > 0) return Promise.resolve({ content: uses, stopReason: "tool_use", usage: USAGE });
    return Promise.resolve({ content: [{ type: "text", text: turn?.text || "Done." }], stopReason: "end_turn", usage: USAGE });
  }

  /** M72-T10: the parts that are there already, as the user's message shows them: the chat's App, its pipelines, the editor's draft. */
  private learn(said: string): void {
    const app = /<current_app acronym="([^"]+)"[^>]*>\n([\s\S]*?)(?=\n<app_pipeline>|\n<\/current_app>)/.exec(said);
    if (app) {
      this.app ??= app[1];
      this.was ??= app[2];
    }
    const blocks = (tag: string) => [...said.matchAll(new RegExp(`<${tag}[^>]*>\\n([\\s\\S]*?)\\n?</${tag}>`, "g"))].map((m) => m[1]);
    for (const source of [...blocks("app_pipeline"), ...blocks("current_pipeline")]) {
      const acronym = acronymIn(source);
      if (acronym !== null) this.pipelines.add(acronym);
    }
    for (const source of blocks("editor_draft")) {
      const acronym = acronymIn(source);
      if (acronym === null) continue;
      if (/^types:/m.test(source)) this.app ??= acronym;
      else this.pipelines.add(acronym);
    }
  }

  private uses(turn: SavedTurn): ChatBlock[] {
    const use = (name: string, input: unknown): ChatBlock => ({ type: "tool_use", id: `toolu_recorded_${++this.ids}`, name, input });
    const plan = turn.brief && use("state_plan", { summary: "As recorded.", pipelines: [], cannot: turn.brief.cannot ?? [] });
    const pipeline = (source: string) => {
      const acronym = acronymIn(source);
      const changes = acronym !== null && this.pipelines.has(acronym) ? acronym : null;
      if (acronym !== null) this.pipelines.add(acronym);
      return use("create_part", { summary: "As recorded.", kind: "pipeline", changes, part: source });
    };
    const parts: ChatBlock[] = [];
    if (turn.appProposal) {
      const was = this.was;
      // Row 54: recorded before Apps had a category: the one the App has now kept, as the model, shown it, keeps it.
      const app = (part: string) => use("create_part", { summary: "As recorded.", kind: "app", changes: this.app, part: was === null ? part : keepingCategory(was, part) });
      // M74-T7d: an answer that removes a type or field its pipelines leave was three changes (the App with the old
      // ones kept, the pipelines, the App without them): a part at a time, as the builder writes them.
      const keeping = this.was === null ? null : keepingRemoved(this.was, turn.appProposal.source);
      parts.push(app(keeping ?? turn.appProposal.source));
      // Its acronym stays what it was first, whatever it is titled later.
      this.app ??= acronymIn(turn.appProposal.source);
      parts.push(...turn.appProposal.pipelines.map(pipeline));
      if (keeping !== null) parts.push(app(turn.appProposal.source));
      this.was = turn.appProposal.source;
    } else if (turn.proposal) parts.push(pipeline(turn.proposal));
    return [...(plan ? [plan] : []), ...parts];
  }
}

/**
 * M74-T7d: an App as `next` writes it, with the types and fields of `was` it removes kept; null: it removes none (or
 * either doesn't read).
 */
function keepingRemoved(was: string, next: string): string | null {
  type Types = Record<string, { fields?: Record<string, unknown> } | undefined>;
  try {
    const [before, after] = [parse(was) as { types?: Types }, parse(next) as { types?: Types }];
    if (!before?.types || !after?.types) return null;
    let removed = false;
    const types: Types = { ...after.types };
    for (const [name, type] of Object.entries(before.types)) {
      const now = types[name];
      if (!now) {
        types[name] = type;
        removed = true;
        continue;
      }
      const lost = Object.entries(type?.fields ?? {}).filter(([field]) => !(field in (now.fields ?? {})));
      if (lost.length > 0) {
        types[name] = { ...now, fields: { ...now.fields, ...Object.fromEntries(lost) } };
        removed = true;
      }
    }
    return removed ? stringify({ ...after, types }) : null;
  } catch {
    return null;
  }
}

/** Row 54: `next` with the category of `was` when it gives none (and `was` has one); as it is otherwise. */
function keepingCategory(was: string, next: string): string {
  try {
    const category = (parse(was) as { category?: unknown } | null)?.category;
    const document = parseDocument(next);
    if (typeof category !== "string" || document.errors.length > 0 || !isMap(document.contents) || document.has("category")) return next;
    document.set("category", category);
    return document.toString();
  } catch {
    return next;
  }
}

/** M74-T7b: the acronym a part's YAML gives it: as written, else as its title makes it; null: neither. */
function acronymIn(source: string): string | null {
  try {
    const value: unknown = parse(source);
    const { acronym, title } = value && typeof value === "object" ? (value as { acronym?: unknown; title?: unknown }) : {};
    if (typeof acronym === "string") return acronym.trim();
    return typeof title === "string" ? acronymFromTitle(title) : null;
  } catch {
    return null;
  }
}
