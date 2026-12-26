import { type ChatBlock, type ChatRequest, type ChatResponse, type LlmChat, type LlmUsage } from "@realentity/storm-llm";
import { acronymFromTitle } from "@realentity/storm-shared";

/** One scripted model call: what it answers, given what it was sent. */
export type Reply = (request: ChatRequest) => ChatResponse;
/** M72-T9: one that answers once it has looked at something (what the chat shows while it is answered). */
export type LaterReply = (request: ChatRequest) => Promise<ChatResponse>;

/**
 * The builder's LLM in tests: answers from a script, one entry per call, and keeps every request (its messages
 * copied as sent) so a test can check what the model saw.
 */
export class ScriptedChat implements LlmChat {
  readonly requests: ChatRequest[] = [];
  private script: (Reply | LaterReply)[] = [];

  /** Replaces what the next calls answer. */
  answer(...replies: (Reply | LaterReply)[]): this {
    this.script = [...replies];
    return this;
  }

  /** Puts these answers before the ones scripted already. */
  first(...replies: Reply[]): this {
    this.script = [...replies, ...this.script];
    return this;
  }

  send(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    const next = this.script.shift();
    if (!next) return Promise.reject(new Error("The script has no more answers"));
    try {
      return Promise.resolve(next(request));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  get last(): ChatRequest {
    const last = this.requests.at(-1);
    if (!last) throw new Error("No request yet");
    return last;
  }

  reset(): void {
    this.requests.length = 0;
    this.script = [];
  }
}

export function usage(tokens = 1000): LlmUsage {
  return {
    models: ["claude-opus-5-5"],
    calls: 1,
    inputTokens: tokens,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.01,
  };
}

let ids = 0;

/** The model calls one or more tools. */
export function callTools(...calls: { name: string; input: unknown }[]): Reply {
  return () => ({
    content: [
      { type: "thinking", thinking: "", signature: "sig" },
      ...calls.map((c): ChatBlock => ({ type: "tool_use", id: `toolu_${++ids}`, name: c.name, input: c.input })),
    ],
    stopReason: "tool_use",
    usage: usage(),
  });
}

/** M72-T4: a pipeline written whole (create_part), as a proposal of it; M72-T10: `changes`, the one it writes again (null: new). */
export const propose = (pipeline: unknown, summary = "A pipeline", changes: string | null = null): Reply =>
  callTools({ name: "create_part", input: { summary, kind: "pipeline", changes, part: pipeline } });

/**
 * M74-T7a: an App written whole and its new pipelines, each with create_part, in one call: the App first (`changes`: the
 * App it writes again, null: a new one), then each pipeline, which joins the App's draft.
 */
export const createAppWith = (app: unknown, pipelines: unknown[], summary: string, changes: string | null = null): Reply =>
  callTools(
    { name: "create_part", input: { summary, kind: "app", changes, part: app } },
    ...pipelines.map((part) => ({ name: "create_part", input: { summary, kind: "pipeline", changes: null, part } })),
  );

/** The model ends its turn with text. */
export function say(text: string): Reply {
  return () => ({ content: [{ type: "text", text, citations: null }], stopReason: "end_turn", usage: usage() });
}

/** The tool results the builder sent back in a request (the last user message). */
export function toolResults(request: ChatRequest): { content: string; is_error?: boolean }[] {
  const last = request.messages.at(-1);
  return (last?.content ?? []).filter((b) => b.type === "tool_result") as unknown as { content: string; is_error?: boolean }[];
}

/** Text of the user message sent in a turn (the first message after the history). */
export function userText(request: ChatRequest): string {
  const users = request.messages.filter((m) => m.role === "user" && m.content.some((b) => b.type === "text"));
  const block = users.at(-1)?.content.find((b) => b.type === "text");
  return typeof block?.text === "string" ? block.text : "";
}

/** M70-T2, M72-T3: a plan the builder states before it proposes a new idea. */
export const PLAN = {
  summary: "Drafts a reply to each recruiter who writes to me, for me to approve.",
  pipelines: [
    {
      acronym: "recruiter_replies",
      title: "Recruiter replies",
      trigger: "every 15 minutes",
      does: "reads new email, keeps recruiters', drafts a reply",
      waitsForMe: "each reply",
      sends: "the reply, to the sender",
    },
  ],
};

/** M74-T7c: a part as a plan names it, by acronym and title; a title alone gives the acronym it proposes. */
export type Planned = string | { acronym: string; title: string };
export function planned(part: Planned): { acronym: string; title: string } {
  return typeof part === "string" ? { acronym: acronymFromTitle(part)!, title: part } : part;
}

/** M72-T6: a plan that names these: what a test builds after it is held to them. */
export function planFor(app: { name: Planned; types: Planned[] } | null, ...pipelines: Planned[]) {
  return {
    summary: "What this test builds.",
    ...(app ? { app: { ...planned(app.name), types: app.types.map((type) => ({ ...planned(type), about: "one of them", fields: ["title"] })) } } : {}),
    pipelines: pipelines.map((p) => ({ ...planned(p), trigger: "every day", does: "what it is for" })),
  };
}

/** The builder states the plan and asks: the turn before a new idea is proposed (M70-T1). */
export function statePlan(brief: unknown = PLAN): Reply[] {
  return [callTools({ name: "state_plan", input: brief }), say("That's what I'd build: agreed?")];
}
