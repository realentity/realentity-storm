import { type ChatBlock, type ChatRequest, type ChatResponse, type LlmChat, type LlmUsage } from "@realentity/storm-llm";
import { parse } from "yaml";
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
  /** M72-T10: what earlier answers proposed, by name: a later one writes them again (`changes`), the rest are new. */
  private app: string | null = null;
  private readonly pipelines = new Set<string>();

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
    const app = /<current_app name="([^"]+)">/.exec(said)?.[1];
    if (app) this.app ??= app;
    const blocks = (tag: string) => [...said.matchAll(new RegExp(`<${tag}[^>]*>\\n([\\s\\S]*?)\\n?</${tag}>`, "g"))].map((m) => m[1]);
    for (const source of [...blocks("app_pipeline"), ...blocks("current_pipeline")]) {
      const name = nameIn(source);
      if (name !== null) this.pipelines.add(name);
    }
    for (const source of blocks("editor_draft")) {
      const name = nameIn(source);
      if (name === null) continue;
      if (/^types:/m.test(source)) this.app ??= name;
      else this.pipelines.add(name);
    }
  }

  private uses(turn: SavedTurn): ChatBlock[] {
    const use = (name: string, input: unknown): ChatBlock => ({ type: "tool_use", id: `toolu_recorded_${++this.ids}`, name, input });
    const plan = turn.brief && use("state_plan", { summary: "As recorded.", pipelines: [], cannot: turn.brief.cannot ?? [] });
    const pipeline = (source: string) => {
      const name = nameIn(source);
      const changes = name !== null && this.pipelines.has(name) ? name : null;
      if (name !== null) this.pipelines.add(name);
      return use("create_part", { summary: "As recorded.", kind: "pipeline", changes, part: source });
    };
    const parts: ChatBlock[] = [];
    if (turn.appProposal) {
      parts.push(use("create_part", { summary: "As recorded.", kind: "app", changes: this.app, part: turn.appProposal.source }));
      this.app = nameIn(turn.appProposal.source) ?? this.app;
      parts.push(...turn.appProposal.pipelines.map(pipeline));
    } else if (turn.proposal) parts.push(pipeline(turn.proposal));
    return [...(plan ? [plan] : []), ...parts];
  }
}

/** The name a part's YAML gives it (its title); null: none. */
function nameIn(source: string): string | null {
  try {
    const value: unknown = parse(source);
    // M74-T2c1: its title (`name:` until T2d).
    const name = value && typeof value === "object" ? ((value as { title?: unknown; name?: unknown }).title ?? (value as { name?: unknown }).name) : undefined;
    return typeof name === "string" ? name.trim() : null;
  } catch {
    return null;
  }
}
