import { type ChatBlock, type ChatRequest, type ChatResponse, type LlmChat, type LlmUsage } from "@realentity/storm-llm";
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

  constructor(private readonly run: SavedRun) {}

  send(request: ChatRequest): Promise<ChatResponse> {
    const last = request.messages.at(-1)?.content ?? [];
    const results = last.some((b) => b.type === "tool_result");
    const said = last.map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
    // A message of the user's, not the tools' answers nor Storm's check of what was changed: the next recorded answer.
    const fromUser = !results && !said.startsWith("<check>");
    if (fromUser) this.turn++;
    const turn = this.run.turns[this.turn] as SavedTurn | undefined;
    const uses = fromUser && turn ? this.uses(turn) : [];
    if (uses.length > 0) return Promise.resolve({ content: uses, stopReason: "tool_use", usage: USAGE });
    return Promise.resolve({ content: [{ type: "text", text: turn?.text || "Done." }], stopReason: "end_turn", usage: USAGE });
  }

  private uses(turn: SavedTurn): ChatBlock[] {
    const use = (name: string, input: unknown): ChatBlock => ({ type: "tool_use", id: `toolu_recorded_${++this.ids}`, name, input });
    const plan = turn.brief && use("state_plan", { summary: "As recorded.", pipelines: [], cannot: turn.brief.cannot ?? [] });
    const parts = turn.appProposal
      ? [
          use("create_part", { summary: "As recorded.", kind: "app", part: turn.appProposal.source }),
          ...turn.appProposal.pipelines.map((p) => use("create_part", { summary: "As recorded.", kind: "pipeline", part: p })),
        ]
      : turn.proposal
        ? [use("create_part", { summary: "As recorded.", kind: "pipeline", part: turn.proposal })]
        : [];
    return [...(plan ? [plan] : []), ...parts];
  }
}
