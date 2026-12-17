import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type BuilderChatView, type BuilderDryRunResponse, type PipelineDetailView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import type request from "supertest";
import { MAX_CALLS_PER_TURN } from "../src/builder/builder";
import { PLAN, callTools, propose, say, ScriptedChat, statePlan, toolResults, userText } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

/** The M4 pipeline, as the builder would propose it: no gate before email.send (the compiler adds it). */
const replies = (instruction = "Reply briefly and warmly as me.", mailbox = "INBOX") => ({
  title: "Recruiter replies",
  trigger: { schedule: "*/15 * * * *", tz: "Europe/Sofia" },
  steps: [
    { id: "fetch", type: "email.fetch", with: { mailbox } },
    { id: "triage", type: "email.classify", with: { messages: "{{fetch.messages}}", instruction: "reply: recruiters writing to me" } },
    { id: "draft", type: "email.draftReply", forEach: "{{triage.kept}}", with: { message: "{{item}}", instruction } },
    {
      id: "send",
      type: "email.send",
      forEach: "{{triage.kept}}",
      with: { to: "{{item.from}}", subject: "{{draft.subject}}", body: "{{draft.body}}", inReplyTo: "{{item.messageId}}" },
    },
  ],
  limits: { "email.send": "20/day" },
});

// M7: the builder chat (docs/design.md §2.1, §2.5), with a scripted model
describe("builder chat", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;
  const llm = new ScriptedChat();

  beforeAll(async () => {
    api = await createTestApp({ builderLlm: llm });
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    llm.reset();
    await db.client.builderChat.deleteMany();
    await db.client.appDraft.deleteMany();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany({ where: { kind: "USER" } });
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const newChat = async (pipelineId?: string) =>
    (await agent.post("/api/builder/chats").send({ pipelineId }).expect(201)).body as BuilderChatView;
  const send = async (chatId: string, text: string, suggestionId?: string) =>
    (await agent.post(`/api/builder/chats/${chatId}/messages`).send({ text, suggestionId }).expect(200)).body as BuilderChatView;
  /** M70-T1: a new chat whose builder has stated its brief: the next message answers it, and it may propose. */
  const briefedChat = async () => {
    const chat = await newChat();
    llm.first(...statePlan());
    await send(chat.chatId, "I have an idea.");
    llm.requests.length = 0;
    return chat;
  };
  const lastProposal = (chat: BuilderChatView) => chat.messages.filter((m) => m.proposal).at(-1)!;
  const createPipeline = async (definition: unknown) =>
    (
      await agent
        .post("/api/pipelines")
        .send(inApp(JSON.stringify(definition)))
        .expect(201)
    ).body as PipelineDetailView;

  it("M7-U1: a proposal that doesn't compile goes back to the builder; what it fixes is shown with plan and policy", async () => {
    const broken = { ...replies(), steps: [{ id: "fetch", type: "email.fetch", with: { folder: "INBOX" } }] };
    llm.answer(propose(broken), propose(replies()), say("Every 15 minutes it drafts replies to recruiters."));
    const chat = await briefedChat();
    const answered = await send(chat.chatId, "Draft replies to recruiters every 15 minutes.");

    const [sentBack] = toolResults(llm.requests[1]);
    expect(sentBack).toMatchObject({ is_error: true });
    expect(sentBack.content).toContain("steps[0].with.folder: unknown parameter for email.fetch");
    const reply = answered.messages[3];
    expect(reply).toMatchObject({ role: "assistant", text: "Every 15 minutes it drafts replies to recruiters.", compileErrors: null });
    expect(reply.proposal).toMatchObject({
      status: "open",
      diff: null,
      policy: { provenance: [expect.objectContaining({ source: "item.from" })] },
    });
    expect(reply.proposal!.source).toContain("title: Recruiter replies");
    expect(answered.costUsd).toBeCloseTo(0.05); // the brief's turn too
  });

  it("M7-U1: when the builder gives up on a broken proposal, the chat shows the compile errors and nothing to save", async () => {
    llm.answer(propose({ title: "x", steps: [{ id: "a", type: "llm.generate", with: {} }] }), say("I couldn't make it compile."));
    const chat = await send((await briefedChat()).chatId, "Write me a poem");
    const reply = chat.messages[3];
    expect(reply.proposal).toBeNull();
    expect(reply.compileErrors).toEqual([{ path: "steps[0].with.instruction", message: "is required" }]);
    await agent.post(`/api/builder/chats/${chat.chatId}/messages/${reply.messageId}/save`).expect(404);
  });

  it("M7-S1: the builder knows only catalog steps; another step type or parameter never becomes a proposal", async () => {
    llm.answer(
      propose({ title: "x", steps: [{ id: "run", type: "shell.exec", with: { command: "rm -rf /" } }] }),
      propose({ title: "x", steps: [{ id: "tell", type: "notify.telegram", with: { text: "hi", chatId: "123" } }] }),
      say("Neither works."),
    );
    const chat = await send((await briefedChat()).chatId, "Run a shell command");
    expect(toolResults(llm.requests[1])[0].content).toContain('unknown step type "shell.exec"');
    expect(toolResults(llm.requests[2])[0].content).toContain("steps[0].with.chatId: unknown parameter for notify.telegram");
    expect(chat.messages[3].proposal).toBeNull();
    expect(await db.client.pipeline.count()).toBe(0);

    // What it builds from: every catalog step in the index (M72-T1), each whole through read_step, nothing else.
    const { system, tools } = llm.requests[0];
    expect(system).toContain("- email.send [side effect]: Sends an email");
    expect(system).not.toContain("shell");
    expect(tools.map((t) => t.name)).toEqual([
      "read_part",
      "create_part",
      "edit_part",
      "remove_part",
      "build",
      "check",
      "state_plan",
      "read_step",
      "read_pages",
      "draft_type",
      "list_examples",
      "read_example",
      "read_app",
      "list_runs",
      "read_run",
    ]);
  });

  it("M7-S2: a builder-made pipeline still gets the gate before its side effect; saving it makes v1 of a new pipeline", async () => {
    llm.answer(propose(replies()), say("Done."));
    const chat = await send((await briefedChat()).chatId, "Draft replies to recruiters");
    const proposal = lastProposal(chat);
    expect(proposal.proposal!.definition.steps.map((s) => [s.id, s.autoInserted ?? false])).toEqual([
      ["fetch", false],
      ["triage", false],
      ["draft", false],
      ["sendGate", true],
      ["send", false],
    ]);
    expect(proposal.proposal!.source).not.toContain("sendGate");

    const saved = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${proposal.messageId}/save`).expect(200))
      .body as BuilderChatView;
    expect(saved.pipelineId).not.toBeNull();
    expect(saved.pipelineName).toBe("Recruiter replies");
    expect(lastProposal(saved).proposal).toMatchObject({ status: "saved", savedVersion: 1 });
    const version = await db.client.pipelineVersion.findFirstOrThrow({ where: { pipelineId: saved.pipelineId! } });
    expect(version).toMatchObject({ version: 1, builderChatId: chat.chatId });
    expect((version.definition as { steps: { id: string }[] }).steps.map((s) => s.id)).toContain("sendGate");
    // M77-T3b: it names no App: it is saved in a small App of its own, named after it.
    expect(proposal.proposal!.definition.app).toBeUndefined();
    const app = await db.client.app.findFirstOrThrow({ where: { kind: "USER" }, include: { pipelines: true } });
    expect(app).toMatchObject({ acronym: "recruiter_replies", pipelines: [expect.objectContaining({ pipelineId: saved.pipelineId })] });
    await agent.post(`/api/builder/chats/${chat.chatId}/messages/${proposal.messageId}/save`).expect(409);
  });

  // M38-T5: from an editor, the builder sees what it has open and what the user is on there
  it("a message from an editor carries its draft (once while unchanged) and what the user is on", async () => {
    const pipeline = await createPipeline(replies());
    const chat = await newChat(pipeline.pipelineId);
    const draft = "title: Recruiter replies\nsteps:\n  - id: fetch\n    type: email.fetch\n    with: { mailbox: Drafts }\n";
    const editor = (focus: string) => ({ source: draft, focus });
    llm.answer(say("Which one?"));
    await agent
      .post(`/api/builder/chats/${chat.chatId}/messages`)
      .send({ text: "Change this", editor: editor("step fetch, input mailbox") })
      .expect(200);
    expect(userText(llm.requests[0])).toContain(`<editor_draft>\n${draft}</editor_draft>`);
    expect(userText(llm.requests[0])).toContain("<editor_focus>step fetch, input mailbox</editor_focus>");

    llm.answer(say("Ok."));
    await agent
      .post(`/api/builder/chats/${chat.chatId}/messages`)
      .send({ text: "And here?", editor: editor("step fetch") })
      .expect(200);
    expect(userText(llm.requests[1])).not.toContain("<editor_draft>");
    expect(userText(llm.requests[1])).toContain("<editor_focus>step fetch</editor_focus>");
    // The chats of an App are listed by it.
    await agent.get("/api/builder/chats?appId=00000000-0000-4000-8000-000000000000").expect(200);
  });

  it("M7-T3: in a pipeline's chat the builder sees the current version once; its edit is a diff, saved as the next version", async () => {
    const pipeline = await createPipeline(replies());
    const chat = await newChat(pipeline.pipelineId);

    llm.answer(propose(replies(undefined, "Work"), "Read the Work mailbox", "recruiter_replies"), say("It now reads Work."));
    const answered = await send(chat.chatId, "Read the Work mailbox instead of INBOX");
    expect(userText(llm.requests[0])).toMatch(/^<current_pipeline version="1" id="[0-9a-f-]+">\ntitle: Recruiter replies\nacronym: recruiter_replies\n/);
    expect(userText(llm.requests[0])).toMatch(/Read the Work mailbox instead of INBOX$/);
    const proposal = lastProposal(answered).proposal!;
    expect(proposal.diff!.changes).toEqual([
      { kind: "step-changed", stepId: "fetch", field: "with.mailbox", before: "INBOX", after: "Work" },
    ]);

    // An unchanged proposal is refused to the builder, not shown to the user.
    llm.answer(propose(replies(), undefined, "recruiter_replies"), say("That's what it does already."));
    await send(chat.chatId, "Keep INBOX after all?");
    expect(toolResults(llm.requests[3])[0]).toMatchObject({ is_error: true, content: "No changes compared to the current version." });

    const saved = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${lastProposal(answered).messageId}/save`).expect(200))
      .body as BuilderChatView;
    expect(lastProposal(saved).proposal).toMatchObject({ status: "saved", savedVersion: 2 });
    const detail = (await agent.get(`/api/pipelines/${pipeline.pipelineId}`).expect(200)).body as PipelineDetailView;
    expect(detail.currentVersion).toBe(2);
    expect(detail.versions[0].changeSummary).toContain("mailbox");

    // The conversation is replayed exactly (thinking blocks included); the new version is shown once more.
    llm.answer(say("OK"));
    await send(chat.chatId, "Thanks");
    const replayed = llm.last.messages;
    const stored = await db.client.builderMessage.findMany({ where: { builderChatId: chat.chatId }, orderBy: { dateCreated: "asc" } });
    expect(replayed.slice(0, -1)).toEqual(stored.flatMap((m) => (m.transcript as unknown[] | null) ?? []).slice(0, replayed.length - 1));
    expect(replayed.some((m) => m.content.some((b) => b.type === "thinking"))).toBe(true);
    expect(userText(llm.last)).toMatch(/^<current_pipeline version="2"/);
  });

  // M70-T1, T2, M72-T3: a new idea is said back (its plan) before it is proposed; a change to what exists is made as asked
  it("a new idea: no proposal before its plan; the plan is shown in the chat; after the user's answer it proposes", async () => {
    llm.answer(propose(replies()), say("Here it is."));
    const chat = await newChat();
    const first = await send(chat.chatId, "Draft replies to recruiters every 15 minutes.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("Not yet: this is a new idea. Say what you will make with state_plan first") as unknown });
    expect(first.messages[1]).toMatchObject({ proposal: null, plan: null });
    expect(first.plan).toBeNull();

    // Stated and proposed in the same turn: the plan is shown, the proposal still waits for the answer.
    llm.answer(callTools({ name: "state_plan", input: PLAN }, { name: "create_part", input: { summary: "x", kind: "pipeline", changes: null, part: replies() } }), say("Agreed?"));
    const briefed = await send(chat.chatId, "Go on.");
    expect(briefed.messages[3]).toMatchObject({ proposal: null, plan: { version: 1, plan: { summary: PLAN.summary, changes: [], keeps: [], setup: [], cannot: [] } } });
    expect(toolResults(llm.last)[1]).toMatchObject({ is_error: true });
    expect(toolResults(llm.last)[0]).toMatchObject({ content: expect.stringContaining("Stop here") as unknown });

    llm.answer(propose(replies()), say("Proposed."));
    const agreed = await send(chat.chatId, "Agreed.");
    expect(agreed.messages[5].proposal).toMatchObject({ status: "open" });
    expect(agreed.messages[3].plan).not.toBeNull();
    expect(agreed.messages[5].plan).toBeNull();

    // A plan that doesn't hold goes back to the builder.
    llm.answer(callTools({ name: "state_plan", input: { pipelines: [] } }), say("Hmm."));
    await send(chat.chatId, "And?");
    expect(toolResults(llm.requests.at(-1)!)[0]).toMatchObject({ is_error: true, content: expect.stringContaining("summary") as unknown });
  });

  it("M72-T3: the plan beside the chat is its latest version, changed by what I say; each part planned, built, then saved", async () => {
    const chat = await newChat();
    llm.first(...statePlan());
    const planned = await send(chat.chatId, "I have an idea.");
    expect(planned.plan).toMatchObject({ version: 1, plan: { summary: PLAN.summary }, parts: [{ kind: "pipeline", acronym: "recruiter_replies", title: "Recruiter replies", status: "planned" }] });

    // A change of mind: the plan stated again, whole; it is what is current, and building to it doesn't wait.
    const weekly = { ...PLAN, pipelines: [{ ...PLAN.pipelines[0], trigger: "every Monday at 9:00" }] };
    llm.answer(callTools({ name: "state_plan", input: weekly }), propose(replies()), say("Weekly, and here it is."));
    const changed = await send(chat.chatId, "Weekly, not every 15 minutes.");
    expect(toolResults(llm.requests.at(-2)!)[0]).toMatchObject({ content: expect.stringContaining("Kept as the plan") as unknown });
    expect(changed.messages.map((m) => m.plan?.version ?? null)).toEqual([null, 1, null, 2]);
    expect(changed.plan).toMatchObject({ version: 2, plan: { pipelines: [{ trigger: "every Monday at 9:00" }] }, parts: [{ acronym: "recruiter_replies", status: "built" }] });
    expect(changed.plan!.dateUpdated).toBe(changed.messages[3].dateCreated);

    const saved = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${changed.messages[3].messageId}/save`).expect(200)).body as BuilderChatView;
    expect(saved.plan?.parts).toEqual([{ kind: "pipeline", acronym: "recruiter_replies", title: "Recruiter replies", status: "saved" }]);
  });

  it("M74-T7c: in a pipeline's chat, only the plan's pipeline with the proposal's acronym is built, then saved; another stays planned", async () => {
    const chat = await newChat();
    const digest = { ...PLAN.pipelines[0], acronym: "weekly_digest", title: "Weekly digest" };
    llm.first(...statePlan({ ...PLAN, pipelines: [...PLAN.pipelines, digest] }));
    await send(chat.chatId, "I have an idea.");
    llm.answer(propose(replies()), say("Here it is."));
    const built = await send(chat.chatId, "Agreed.");
    expect(built.plan?.parts).toEqual([
      { kind: "pipeline", acronym: "recruiter_replies", title: "Recruiter replies", status: "built" },
      { kind: "pipeline", acronym: "weekly_digest", title: "Weekly digest", status: "planned" },
    ]);
    const saved = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${built.messages.at(-1)!.messageId}/save`).expect(200)).body as BuilderChatView;
    expect(saved.plan?.parts.map((p) => p.status)).toEqual(["saved", "planned"]);
  });

  it("a change to a pipeline that exists, or to an editor's draft, doesn't wait for an answer to its plan", async () => {
    const pipeline = await createPipeline(replies());
    const chat = await newChat(pipeline.pipelineId);
    llm.answer(propose(replies(undefined, "Work"), undefined, "recruiter_replies"), say("It reads Work now."));
    expect(lastProposal(await send(chat.chatId, "Read Work instead.")).proposal).toMatchObject({ status: "open" });
    // Its plan says what changes and what stays, and it is made in the same message.
    const plan = { summary: "Reads Archive.", pipelines: [], changes: ["read the Archive folder"], touches: [{ part: "recruiter_replies", at: ["steps.fetch.with.mailbox"] }], keeps: ["the replies, as they are"] };
    llm.answer(callTools({ name: "state_plan", input: plan }, { name: "create_part", input: { summary: "Archive", kind: "pipeline", changes: "recruiter_replies", part: replies(undefined, "Archive") } }), say("Archive now."));
    const changed = await send(chat.chatId, "Read Archive, and keep the replies.");
    expect(toolResults(llm.requests.at(-1)!)).toMatchObject([{ content: expect.stringContaining("Kept as the plan") as unknown }, { content: expect.stringContaining("Compiled.") as unknown }]);
    expect(changed.plan).toMatchObject({ version: 1, plan: { changes: plan.changes, touches: plan.touches, keeps: plan.keeps }, parts: [] });
    expect(lastProposal(changed).proposal).toMatchObject({ status: "open" });
    // M72-T6: only what the plan touches.
    expect(lastProposal(changed).proposal?.check).toEqual({ errors: [], warnings: [] });

    const draft = await newChat();
    llm.answer(propose(replies(), undefined, "recruiter_replies"), say("Done."));
    await agent
      .post(`/api/builder/chats/${draft.chatId}/messages`)
      .send({ text: "Tidy this", editor: { source: "title: Recruiter replies\nsteps: []\n" } })
      .expect(200);
    // Saved as a new pipeline beside the saved one (M74-T2c1: titles may repeat), so the check finds nothing to send back.
    expect(toolResults(llm.requests.at(-1)!)[0]).toMatchObject({ content: expect.stringContaining("Compiled.") as unknown });
    // M72-T8: the draft unchanged, it isn't shown again: that it was is known from the chat's earlier messages.
    llm.answer(propose(replies(undefined, "Work"), undefined, "recruiter_replies"), say("Done again."));
    await agent
      .post(`/api/builder/chats/${draft.chatId}/messages`)
      .send({ text: "And read Work", editor: { source: "title: Recruiter replies\nsteps: []\n" } })
      .expect(200);
    expect(JSON.stringify(llm.requests.at(-2)!.messages.at(-1))).not.toContain("<editor_draft>");
    expect(toolResults(llm.requests.at(-1)!)[0]).toMatchObject({ content: expect.stringContaining("Compiled.") as unknown });
  });

  it("a new proposal supersedes the open one before it", async () => {
    llm.answer(propose(replies("First")), say("One."), propose(replies("Second"), undefined, "recruiter_replies"), say("Two."));
    const chat = await briefedChat();
    await send(chat.chatId, "Draft replies");
    const after = await send(chat.chatId, "Change the instruction");
    expect(after.messages.filter((m) => m.proposal).map((m) => m.proposal!.status)).toEqual(["superseded", "open"]);
    await agent.post(`/api/builder/chats/${chat.chatId}/messages/${after.messages[3].messageId}/save`).expect(409);
  });

  it("M7-T4: 'why did it skip X?' is answered from this pipeline's runs, shortened and marked as data", async () => {
    const pipeline = await createPipeline(replies());
    const other = await createPipeline({ ...replies(), title: "Other" });
    const run = await db.client.run.create({
      data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, trigger: "schedule", status: "DONE", finishedAt: new Date() },
    });
    await db.client.step.create({
      data: {
        runId: run.runId,
        stepKey: "triage",
        type: "email.classify",
        status: "DONE",
        input: { instruction: "reply: recruiters" },
        output: {
          kept: [],
          dropped: [{ subject: "Senior .NET role at Acme", text: "x".repeat(5000) }],
          results: [{ index: 0, label: "skip", reason: "A mass mailing from an agency, not written to me." }],
        },
      },
    });
    const otherRun = await db.client.run.create({
      data: { userId, pipelineVersionId: other.current!.pipelineVersionId, trigger: "manual", status: "DONE" },
    });

    llm.answer(
      callTools(
        { name: "list_runs", input: {} },
        { name: "read_run", input: { runId: run.runId, stepKey: "triage" } },
        { name: "read_run", input: { runId: otherRun.runId } },
      ),
      say("It was labelled skip: a mass mailing from an agency."),
    );
    const chat = await send((await newChat(pipeline.pipelineId)).chatId, "Why did it skip the Acme job?");

    const [list, read, foreign] = toolResults(llm.requests[1]);
    expect(list.content).toContain(`${run.runId} · v1 · DONE · schedule`);
    expect(list.content).not.toContain(otherRun.runId);
    expect(read.content).toMatch(/^<run_data>\n/);
    expect(read.content).toContain("## triage (email.classify): DONE");
    expect(read.content).toContain("A mass mailing from an agency, not written to me.");
    expect(read.content).toContain("… [5000 chars]");
    expect(read.content.length).toBeLessThan(3000);
    expect(foreign).toMatchObject({ is_error: true, content: "No such run of this pipeline." });
    expect(chat.messages[1].text).toBe("It was labelled skip: a mass mailing from an agency.");
  });

  it("M7-T5: a reflection suggestion shows in the pipeline's chat; the proposal made from it marks it done when saved", async () => {
    const pipeline = await createPipeline(replies());
    const { suggestionId } = await db.client.pipelineSuggestion.create({
      data: {
        userId,
        pipelineId: pipeline.pipelineId,
        text: "Only draft for emails written to me personally.",
        rationale: "8 of 10 rejected were newsletters",
        source: "reflection:r",
      },
    });
    const chat = await newChat(pipeline.pipelineId);
    expect(chat.suggestions).toEqual([expect.objectContaining({ suggestionId, text: "Only draft for emails written to me personally." })]);

    llm.answer(propose(replies("Reply only if it was written to me personally."), undefined, "recruiter_replies"), say("Tightened."));
    const answered = await send(chat.chatId, "Apply this suggestion", suggestionId);
    expect(userText(llm.requests[0])).toContain(
      "<reflection_suggestion>\nOnly draft for emails written to me personally.\nWhy: 8 of 10 rejected were newsletters\n</reflection_suggestion>",
    );
    await agent.post(`/api/builder/chats/${chat.chatId}/messages/${lastProposal(answered).messageId}/save`).expect(200);
    expect(await db.client.pipelineSuggestion.findUniqueOrThrow({ where: { suggestionId } })).toMatchObject({ status: "DONE" });
    expect((await agent.get(`/api/builder/chats/${chat.chatId}`).expect(200)).body).toMatchObject({ suggestions: [] });

    // Only an open suggestion of this chat's pipeline.
    await agent.post(`/api/builder/chats/${chat.chatId}/messages`).send({ text: "again", suggestionId }).expect(400);
  });

  it("a failed turn is shown but left out of what the builder sees next", async () => {
    const chat = await newChat();
    llm.answer(() => {
      throw new Error("overloaded");
    });
    const failed = await send(chat.chatId, "First try");
    expect(failed.messages[1].error).toBe("The builder could not be reached: overloaded");

    llm.answer(say("Hi"));
    await send(chat.chatId, "Second try");
    expect(llm.last.messages).toHaveLength(1);
    // The failed turn's recipe list never reached the builder: shown again.
    expect(userText(llm.last)).toBe("<apps>\nnone yet\n</apps>\n\n<saved_recipes>\nnone yet\n</saved_recipes>\n\nSecond try");
  });

  it("M9: the builder sees the saved recipes in the message when they change; a chat keeps the system prompt it started with", async () => {
    const chat = await newChat();
    llm.answer(say("Which site?"));
    await send(chat.chatId, "Find .NET jobs on dev.bg every morning");
    expect(userText(llm.last)).toBe(
      "<apps>\nnone yet\n</apps>\n\n<saved_recipes>\nnone yet\n</saved_recipes>\n\nFind .NET jobs on dev.bg every morning",
    );
    const started = llm.last.system;
    expect((await db.client.builderChat.findUniqueOrThrow({ where: { builderChatId: chat.chatId } })).system).toBe(started);

    const { recipeId } = await db.client.recipe.create({ data: { userId, acronym: "dev_bg_search", title: "dev.bg jobs", site: "dev.bg" } });
    await db.client.recipeVersion.create({
      data: {
        recipeId,
        userId,
        version: 1,
        steps: {
          url: "https://dev.bg/company/jobs/{category}/",
          params: { category: { description: "a dev.bg category" } },
          item: ".job-list-item",
          fields: { url: { selector: "a", attr: "href", required: true } },
          detail: { fields: { salary: { selector: ".salary" } } },
        },
      },
    });
    try {
      llm.answer(say("Proposing"));
      await send(chat.chatId, "dev.bg");
      expect(userText(llm.last)).toBe(
        "<saved_recipes>\n- dev_bg_search (\"dev.bg jobs\", dev.bg) v1: params category (a dev.bg category); fields url; detail fields salary\n</saved_recipes>\n\ndev.bg",
      );
      llm.answer(say("Done"));
      await send(chat.chatId, "Thanks");
      expect(userText(llm.last)).toBe("Thanks");

      // Earlier thinking is bound to the system prompt it was produced with: a later catalog doesn't replace it.
      await db.client.builderChat.update({ where: { builderChatId: chat.chatId }, data: { system: "The prompt this chat started with" } });
      llm.answer(say("Still here"));
      await send(chat.chatId, "Again");
      expect(llm.last.system).toBe("The prompt this chat started with");
    } finally {
      await db.client.recipe.deleteMany();
    }
  });

  it(`a turn that keeps calling tools stops after ${MAX_CALLS_PER_TURN} calls`, async () => {
    llm.answer(...Array.from({ length: MAX_CALLS_PER_TURN + 1 }, () => callTools({ name: "list_runs", input: {} })));
    const chat = await send((await newChat()).chatId, "Loop");
    expect(chat.messages[1].error).toContain(`more than ${MAX_CALLS_PER_TURN} steps`);
    expect(llm.requests).toHaveLength(MAX_CALLS_PER_TURN);
  });

  it("a proposal for a new pipeline can be dry-run first: the draft and the chat then belong to a pipeline, saved as v1", async () => {
    llm.answer(propose(replies()), say("Done."));
    const chat = await send((await briefedChat()).chatId, "Draft replies");
    const messageId = lastProposal(chat).messageId;
    const dry = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${messageId}/dry-run`).expect(202))
      .body as BuilderDryRunResponse;
    expect(dry.run).toMatchObject({ dryRun: true, status: "QUEUED", version: 1 });
    expect(dry.chat.pipelineId).toBe(dry.run.pipelineId);
    expect((await agent.get(`/api/builder/chats?pipelineId=${dry.run.pipelineId}`).expect(200)).body).toEqual([
      expect.objectContaining({ chatId: chat.chatId, title: "I have an idea." }),
    ]);

    // M77-T3b: its first dry run makes its App, with the draft; the save, of a text that names none, stays in it.
    const made = (await agent.get(`/api/pipelines/${dry.run.pipelineId}`).expect(200)).body as PipelineDetailView;
    expect(made.app).toMatchObject({ acronym: "recruiter_replies" });

    await agent.post(`/api/builder/chats/${chat.chatId}/messages/${messageId}/save`).expect(200);
    const detail = (await agent.get(`/api/pipelines/${dry.run.pipelineId}`).expect(200)).body as PipelineDetailView;
    expect(detail).toMatchObject({ currentVersion: 1, hasDraft: false, app: made.app });
    expect(await db.client.app.count({ where: { kind: "USER" } })).toBe(1);
  });

  it("M77-T3b: a new pipeline that names its App is dry-run and saved in it; one that names another App than its own is asked", async () => {
    await agent.post("/api/apps").send({ source: "title: Notes\n" }).expect(201);
    llm.answer(propose({ ...replies(), app: "notes" }), say("Done."));
    const chat = await send((await briefedChat()).chatId, "Draft replies, in Notes");
    const messageId = lastProposal(chat).messageId;
    const dry = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${messageId}/dry-run`).expect(202)).body as BuilderDryRunResponse;
    const made = (await agent.get(`/api/pipelines/${dry.run.pipelineId}`).expect(200)).body as PipelineDetailView;
    expect(made.app).toMatchObject({ acronym: "notes" });
    expect(await db.client.app.count({ where: { kind: "USER" } })).toBe(1);

    // In its chat, a proposal naming another App isn't kept in its own: the save asks which.
    await agent.post("/api/apps").send({ source: "title: Evening\n" }).expect(201);
    llm.answer(propose({ ...replies("Reply in one line."), app: "evening" }, "Shorter", "recruiter_replies"), say("Done."));
    const moved = await send(chat.chatId, "Shorter replies, in Evening");
    await agent.post(`/api/builder/chats/${chat.chatId}/messages/${lastProposal(moved).messageId}/save`).expect(409);
  });

  it("chats are the user's own only; one turn at a time per chat", async () => {
    const chat = await newChat();
    await agent.get("/api/builder/chats/00000000-0000-4000-8000-000000000000").expect(404);
    await agent.post("/api/builder/chats").send({ pipelineId: "00000000-0000-4000-8000-000000000000" }).expect(404);

    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const blocking: ScriptedChat["send"] = async () => {
      await slow;
      return {
        content: [{ type: "text", text: "late" }],
        stopReason: "end_turn",
        usage: { models: [], calls: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
      };
    };
    const original = llm.send.bind(llm);
    llm.send = blocking;
    try {
      const first = agent
        .post(`/api/builder/chats/${chat.chatId}/messages`)
        .send({ text: "one" })
        .then((r) => r);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await agent.post(`/api/builder/chats/${chat.chatId}/messages`).send({ text: "two" }).expect(409);
      release();
      expect((await first).status).toBe(200);
    } finally {
      release();
      llm.send = original;
    }
  });
});

describe("builder chat without a model set up", () => {
  it("says the builder is unavailable instead of failing", async () => {
    const api = await createTestApp({ builderLlm: null });
    try {
      const agent = await api.signedIn();
      const chat = (await agent.post("/api/builder/chats").send({}).expect(201)).body as BuilderChatView;
      expect(chat.available).toBe(false);
      await agent.post(`/api/builder/chats/${chat.chatId}/messages`).send({ text: "hi" }).expect(503);
    } finally {
      const db = createPrismaConnection();
      await db.client.builderChat.deleteMany();
      await db.close();
      await api.close();
    }
  });
});
