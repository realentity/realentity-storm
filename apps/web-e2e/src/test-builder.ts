import { acronymFromTitle, readAppPackage } from "@realentity/storm-shared";
import { exampleFiles } from "@realentity/storm-shared/example-files";
import { parse } from "yaml";
import { replayedChange, replayedParts, replayedPlan, replayedQuestion } from "./test-replay";

/**
 * M67-T5: the App the chat proposes to run: the starter example (its feeds read by the http.fetch stand-in), named its
 * own. M74-T2c1: its acronym made from the name it was first proposed under (`first`), as a model writes it once and
 * keeps it when it renames the App; each test's App has its own.
 */
export const CHAT_APP = "Chat releases";
function chatApp(name = CHAT_APP, first = name, mapped = false): { summary: string; app: string; pipelines: unknown[] } {
  // The App's acronym is its first name's. M74-T2c2: so is its pipeline's (the example's, from its key, has the same
  // words), which its button names: a new pipeline's acronym is free among all the user's, and each test's is its own.
  const acronym = acronymFromTitle(first)!;
  const renamed = (source: string) => source.replaceAll("Releases to read", name).replaceAll("releases_to_read", acronym);
  const [app, ...pipelines] = readAppPackage(exampleFiles()["releases-to-read"]).documents;
  const read = pipelines.map((p) => parse(renamed(p.source)) as { steps: { id: string; type: string; with: Record<string, unknown> }[] });
  // M75-T5: "…, with a mapper": its feeds' items mapped onto release first, field by field.
  if (mapped) for (const p of read) p.steps = withMapper(p.steps);
  return { summary: "New releases of the projects you follow, to read", app: renamed(app.source), pipelines: read };
}

/** M75-T5: a data.mapTo onto release between the read and the save, which saves what it maps. */
function withMapper(steps: { id: string; type: string; with: Record<string, unknown> }[]) {
  const releases = { id: "releases", type: "data.mapTo", with: { items: "{{feeds.items}}", type: "release", fields: { id: "id", title: "title", url: "link.href" } } };
  return steps.flatMap((s) => (s.type === "data.save" ? [releases, { ...s, with: { ...s.with, items: "{{releases.items}}" } }] : [s]));
}

/**
 * The builder's model in the browser tests (the shape of @realentity/storm-llm's LlmChat): nothing goes to Claude. Asked to
 * "also include <place>", it adds the place to the search query of the pipeline it was shown and proposes that;
 * after a tool result it answers in one sentence; "a new idea: …" gets a plan back (M70-T2, M72-T3), and "weekly, not
 * daily" that plan changed; "a lone pipeline as <name>: …" a plan of one pipeline of no App, and "agreed: build it
 * alone" (or "in <App's acronym>") then that pipeline (M77-T3b); anything else gets a question back. "A new idea to run: …" gets the brief of an App to run, and "Agreed" then that App (M67-T5). An editor's draft (M38-T5) wins
 * over the saved version. "Also include <place>, as planned" states a plan of that change first, and changes the
 * description besides, which it doesn't take out when the check says so (M72-T6). A message ending ", slowly" is
 * answered after a while, so the turn's progress can be seen, and one ending "in Markdown" gets MARKDOWN_ANSWER (M72-T9).
 * An idea "…, with a mapper" proposes its pipeline with a data.mapTo onto release before the save, and a lone pipeline
 * "…, with a mapper" one onto post (M75-T5). In an App's chat, "remove the note field" removes its release type's note
 * field (M72-E1).
 */
export const TEST_BUILDER_LLM = {
  async send(request: SentRequest) {
    const last = request.messages.at(-1)?.content ?? [];
    const said = last.map((b) => (b.type === "text" ? String(b.text) : "")).join("");
    if (/, slowly$/i.test(said.trim())) await new Promise((resolve) => setTimeout(resolve, SLOWLY_MS));
    return answer(request);
  },
};

type SentRequest = { messages: { role: string; content: { type: string; [key: string]: unknown }[] }[] };
const SLOWLY_MS = 3000;
export const MARKDOWN_ANSWER = [
  "It does **two** things:",
  "",
  "1. reads the `INBOX`",
  "2. replies to recruiters",
  "",
  "| Step | Does |",
  "| --- | --- |",
  "| fetch | reads |",
  "",
  'See [the docs](https://example.com/docs), not [this](javascript:alert("x")). <b id="raw">raw</b>',
].join("\n");

function answer(request: SentRequest) {
  const usage = {
    models: ["claude-opus-5-5"],
    calls: 1,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.001,
  };
  const last = request.messages.at(-1)?.content ?? [];
  if (last.some((b) => b.type === "tool_result")) {
    const failed = last.some((b) => b.type === "tool_result" && b.is_error);
    const briefed = last.some((b) => b.type === "tool_result" && String(b.content).startsWith("Shown to the user as the plan"));
    const replanned = last.some((b) => b.type === "tool_result" && String(b.content).startsWith("Kept as the plan"));
    const app = last.some((b) => b.type === "tool_result" && String(b.content).startsWith("Compiled. The user sees the App"));
    let text = "The search now includes it.";
    // What the compiler said, first, so a test sees why.
    const error = last.find((b) => b.type === "tool_result" && b.is_error);
    if (failed) text = `That didn't compile. ${(typeof error?.content === "string" ? error.content : "").slice(0, 600)}`.trim();
    else if (briefed) text = "That's what I'd build: agreed?";
    else if (replanned && last.length === 1) text = "The plan says weekly now.";
    else if (app) text = "Here it is: save it, then try it.";
    return Promise.resolve({
      content: [{ type: "text", text }],
      stopReason: "end_turn",
      usage,
    });
  }

  // The pipeline as last shown to the builder, and what the test asked.
  const texts = request.messages
    .filter((m) => m.role === "user")
    .flatMap((m) => m.content.filter((b) => b.type === "text").map((b) => String(b.text)));
  const shown = texts
    .map(
      (t) =>
        /<editor_draft>\n([\s\S]*?)<\/editor_draft>/.exec(t)?.[1] ??
        /<current_pipeline[^>]*>\n([\s\S]*?)<\/current_pipeline>/.exec(t)?.[1],
    )
    .filter(Boolean)
    .at(-1);
  // M72-T9: an answer in Markdown, with what must never run: raw HTML and a javascript: link.
  if (/in markdown\.?$/i.test(texts.at(-1) ?? "")) {
    return Promise.resolve({ content: [{ type: "text", text: MARKDOWN_ANSWER }], stopReason: "end_turn", usage });
  }
  // M72-E1: in an App's chat, "remove the note field": the field removed from its release type, by edit_part.
  const about = texts.map((t) => /<current_app acronym="([^"]+)"/.exec(t)?.[1]).filter(Boolean).at(-1);
  if (about && /remove the note field/i.test(texts.at(-1) ?? "")) {
    const input = { summary: "Releases without a note", part: about, edits: [{ op: "remove", at: "types.release.fields.note" }] };
    return Promise.resolve({ content: [{ type: "tool_use", id: "toolu_remove_note", name: "edit_part", input }], stopReason: "tool_use", usage });
  }
  // M73-T7: an example App's description, as its case says it: the plan of the App recorded for it (a vague one asked
  // about first); agreed, that App and its pipelines as recorded. A change a case asks in an App's or a pipeline's chat:
  // the parts it changed, as recorded (src/test-replay.ts).
  const change = replayedChange(texts.at(-1) ?? "", texts);
  if (change) {
    const content = change.map((input, i) => ({ type: "tool_use", id: `toolu_replay_change_${i}`, name: "create_part", input }));
    return Promise.resolve({ content, stopReason: "tool_use", usage });
  }
  const question = replayedQuestion(texts.at(-1) ?? "");
  if (question) return Promise.resolve({ content: [{ type: "text", text: question }], stopReason: "end_turn", usage });
  const replayed = replayedPlan(texts.at(-1) ?? "");
  if (replayed) return Promise.resolve({ content: [{ type: "tool_use", id: "toolu_replay_plan", name: "state_plan", input: replayed }], stopReason: "tool_use", usage });
  const parts = /\bagreed: propose it/i.test(texts.at(-1) ?? "") ? replayedParts(texts) : null;
  if (parts) {
    const content = parts.map((input, i) => ({ type: "tool_use", id: `toolu_replay_${i}`, name: "create_part", input }));
    return Promise.resolve({ content, stopReason: "tool_use", usage });
  }
  // M67-T5: a new idea to run: a brief of the starter's kind; agreed, the starter proposed as an App of its own,
  // named as the idea said ("a new idea to run as <name>: …", M72-T2), else CHAT_APP.
  const idea = texts.map((t) => /a new idea to run(?: as ([^:]+))?:/i.exec(t)).filter(Boolean).at(-1);
  const named = idea?.[1]?.trim() ?? CHAT_APP;
  if (/a new idea to run(?: as [^:]+)?:/i.test(texts.at(-1) ?? "")) {
    // M74-T7c: its App and pipeline by the acronyms they will be written with.
    const feeds = chatApp(named).pipelines[0] as { title: string; acronym?: string };
    const brief = {
      summary: "Reads the release feeds of the projects you follow and keeps each new release to read.",
      app: {
        acronym: acronymFromTitle(named),
        title: named,
        types: [{ acronym: "release", title: "Release", about: "a release of a project you follow", fields: ["its title", "its page"] }],
      },
      pipelines: [{ acronym: acronymOf(feeds), title: feeds.title, trigger: "every day at 9:00, and its Check now button", does: "reads each feed", sends: "nothing" }],
      setup: [],
      cannot: [],
    };
    return Promise.resolve({ content: [{ type: "tool_use", id: "toolu_run_brief", name: "state_plan", input: brief }], stopReason: "tool_use", usage });
  }
  if (/\bagreed: propose it/i.test(texts.at(-1) ?? "") && idea) {
    // M72-T10: proposed again, it writes the App of the first proposal again (`changes`: M74-T7b: its acronym, its first
    // name's); the first is new. "Agreed: propose it as <name>." renames it.
    const agreed = texts.map((t) => /\bagreed: propose it(?: as ([^.]+))?/i.exec(t)).filter((m) => m !== null);
    const nameNow = agreed.slice(0, -1).reduce((name, m) => m[1]?.trim() ?? name, named);
    const to = agreed.at(-1)![1]?.trim() ?? nameNow;
    // M74-T7a: with the part tools, each part in a create_part of its own, in one call: new, the App first, then its
    // pipelines, which join its draft; written again, its pipelines first (by their acronyms), then the App. They keep their
    // titles, in the App by its acronym (its first name's, which a rename keeps).
    const { summary, app, pipelines } = chatApp(to, named, /, with a mapper/i.test(idea.input));
    const again = agreed.length > 1;
    const appUse = { type: "tool_use", id: "toolu_run_app", name: "create_part", input: { summary, kind: "app", changes: again ? acronymFromTitle(named) : null, part: app } };
    const pipelineUses = pipelines.map((part, i) => ({
      type: "tool_use",
      id: `toolu_run_pipeline_${i}`,
      name: "create_part",
      input: { summary, kind: "pipeline", changes: again ? acronymOf(part as { title: string; acronym?: string }) : null, part },
    }));
    const content = again ? [...pipelineUses, appUse] : [appUse, ...pipelineUses];
    return Promise.resolve({ content, stopReason: "tool_use", usage });
  }
  // M77-T3b: "a lone pipeline as <name>: …": a plan of one pipeline of no App; "agreed: build it alone", that pipeline.
  const lone = texts.map((t) => /a lone pipeline as ([^:]+):/i.exec(t)).filter(Boolean).at(-1)?.[1]?.trim();
  if (lone && /a lone pipeline as [^:]+:/i.test(texts.at(-1) ?? "")) {
    const brief = {
      summary: "Thanks each recruiter who writes about a dotnet job.",
      pipelines: [{ acronym: acronymFromTitle(lone), title: lone, trigger: "by hand", does: "finds the recruiters' messages", sends: "a thank-you to each" }],
      setup: [],
      cannot: [],
    };
    return Promise.resolve({ content: [{ type: "tool_use", id: "toolu_lone_brief", name: "state_plan", input: brief }], stopReason: "tool_use", usage });
  }
  const build = /\bagreed: build it (?:alone|in (\w+))/i.exec(texts.at(-1) ?? "");
  if (lone && build) {
    // M75-T5: "…, with a mapper" (built in an App with a post type): the search's items mapped onto post and kept.
    const mapped = texts.some((t) => /a lone pipeline as [^:]+:.*, with a mapper/i.test(t));
    const kept = [
      { id: "posts", type: "data.mapTo", with: { items: "{{search.items}}", type: "post", fields: { url: "link", title: "title" } } },
      { id: "keep", type: "data.save", with: { items: "{{posts.items}}", type: "post" } },
    ];
    const part = {
      title: lone,
      ...(build[1] ? { app: build[1] } : {}),
      trigger: "manual",
      steps: [
        { id: "search", type: "test.search", with: { query: "dotnet" } },
        ...(mapped ? kept : [{ id: "reply", type: "test.send", forEach: "{{search.items}}", with: { to: "{{item.recruiter}}", body: "Thanks for {{item.title}}" } }]),
      ],
    };
    const input = { summary: `Thanks recruiters (${lone})`, kind: "pipeline", changes: null, part };
    return Promise.resolve({ content: [{ type: "tool_use", id: "toolu_lone", name: "create_part", input }], stopReason: "tool_use", usage });
  }
  // M70-T2: a new idea is said back as a plan first; M72-T3: "weekly, not daily" changes it.
  const weekly = /weekly, not daily/i.test(texts.at(-1) ?? "");
  if (/a new idea:/i.test(texts.at(-1) ?? "") || (weekly && texts.some((t) => /a new idea:/i.test(t)))) {
    const brief = {
      summary: "Watches the prices of the products you choose and tells you when one gets cheaper.",
      app: { acronym: "prices", title: "Prices", types: [{ acronym: "product", title: "Product", about: "a product you watch, by its page", fields: ["its page (you type it)", "the price"] }] },
      pipelines: [{ acronym: "watch", title: "Watch", trigger: weekly ? "every Monday at 8:00" : "every day at 8:00", does: "reads each product's price", sends: "a Telegram message to you" }],
      setup: ["Telegram"],
      cannot: ["buying for you"],
      ...(weekly ? { decisions: ["weekly, not daily: one message a week is enough"] } : {}),
    };
    return Promise.resolve({ content: [{ type: "tool_use", id: weekly ? "toolu_replan" : "toolu_brief", name: "state_plan", input: brief }], stopReason: "tool_use", usage });
  }
  if (texts.at(-1)?.startsWith("<check>")) {
    return Promise.resolve({ content: [{ type: "text", text: "The search now includes it. I described it too." }], stopReason: "end_turn", usage });
  }
  const place = /also include (\w+)/i.exec(texts.at(-1) ?? "")?.[1];
  if (!shown || !place) {
    return Promise.resolve({ content: [{ type: "text", text: "Which place should I add?" }], stopReason: "end_turn", usage });
  }
  // M72-T4: the change made at its place with edit_part, on the pipeline as shown (the editor's draft first).
  const pipeline = parse(shown) as { title: string; acronym?: string; steps: { id: string; with: Record<string, unknown> }[] };
  const search = pipeline.steps.find((s) => s.id === "search");
  const edits = search ? [{ op: "set", at: "steps.search.with.query", value: `${String(search.with.query)} ${place}` }] : [];
  if (search && /, as planned$/i.test(texts.at(-1) ?? "")) {
    const touches = [{ part: acronymOf(pipeline), at: ["steps.search.with.query"] }];
    const plan = { summary: `Searches in ${place} too.`, pipelines: [], changes: [`search in ${place} too`], touches };
    const all = [...edits, { op: "add", at: "description", value: `Searches in ${place}` }];
    return Promise.resolve({
      content: [
        { type: "tool_use", id: "toolu_plan", name: "state_plan", input: plan },
        { type: "tool_use", id: "toolu_planned", name: "edit_part", input: { summary: `Also search in ${place}`, part: acronymOf(pipeline), edits: all } },
      ],
      stopReason: "tool_use",
      usage,
    });
  }
  return Promise.resolve({
    content: [{ type: "tool_use", id: "toolu_e2e", name: "edit_part", input: { summary: `Also search in ${place}`, part: acronymOf(pipeline), edits } }],
    stopReason: "tool_use",
    usage,
  });
}

/** M74-T7b: a part's acronym, as the builder names it: as written, else as its title makes it. */
function acronymOf(part: { title: string; acronym?: string }): string {
  return part.acronym ?? acronymFromTitle(part.title) ?? part.title;
}
