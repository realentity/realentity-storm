import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type BuilderChatView, type PipelineDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { callTools, planFor, say, ScriptedChat, toolResults, userText } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

// M72-T9: a chat started as a question about a pipeline's runs only reads: what would change something (a plan, a
// build, a part) is refused in code, whatever the model is asked; it is said to be a question, once while it is shown.

const NEWS = { title: "News", steps: [{ id: "tell", type: "notify.telegram", with: { text: "The news" } }] };

describe("a question about runs", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  const llm = new ScriptedChat();

  beforeAll(async () => {
    api = await createTestApp({ builderLlm: llm });
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    llm.reset();
    await db.client.builderChat.deleteMany();
    await db.client.pipeline.deleteMany();
    // M77-T3c1: the small Apps its pipelines were saved in.
    await db.client.app.deleteMany({ where: { kind: "USER" } });
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const createPipeline = async () =>
    ((await agent.post("/api/pipelines").send(inApp(JSON.stringify(NEWS))).expect(201)).body as PipelineDetailView).pipelineId;
  const send = async (chatId: string, text: string) =>
    (await agent.post(`/api/builder/chats/${chatId}/messages`).send({ text }).expect(200)).body as BuilderChatView;

  it("only reads: a plan, a build and a part are refused, the runs are read, and it is said to be a question once", async () => {
    const pipelineId = await createPipeline();
    const chat = (await agent.post("/api/builder/chats").send({ pipelineId, readOnly: true }).expect(201)).body as BuilderChatView;
    expect(chat).toMatchObject({ readOnly: true, pipelineId });

    llm.answer(
      callTools(
        { name: "list_runs", input: {} },
        { name: "state_plan", input: planFor(null, "News") },
        { name: "create_part", input: { summary: "More news", kind: "pipeline", changes: null, part: { ...NEWS, title: "More news" } } },
        { name: "edit_part", input: { summary: "Other news", part: "news", edits: [{ op: "set", at: "steps.tell.with.text", value: "Other news" }] } },
        { name: "build", input: { parts: ["News"] } },
      ),
      say("It hasn't run yet."),
    );
    const answered = await send(chat.chatId, "Why didn't it send anything?");
    const [list, ...changes] = toolResults(llm.requests[1]);
    expect(list).not.toMatchObject({ is_error: true });
    expect(changes).toHaveLength(4);
    for (const refused of changes) expect(refused).toMatchObject({ is_error: true, content: expect.stringContaining("only reads") as unknown });
    expect(answered.messages.at(-1)).toMatchObject({ text: "It hasn't run yet.", proposal: null, appProposal: null, plan: null });
    expect(answered.plan).toBeNull();
    // M72-T9: the steps it took, under its answer: the refused ones marked.
    expect(answered.messages.at(-1)?.steps).toEqual([
      { tool: "list_runs", about: "", failed: false },
      { tool: "state_plan", about: expect.any(String) as unknown, failed: true },
      { tool: "create_part", about: "More news", failed: true },
      { tool: "edit_part", about: "news", failed: true },
      { tool: "build", about: "", failed: true },
    ]);
    expect(answered.messages[0].steps).toEqual([]);
    expect(userText(llm.requests[0])).toContain("<question_about_runs>");

    llm.answer(say("Still nothing."));
    await send(chat.chatId, "And now?");
    expect(userText(llm.requests.at(-1)!)).not.toContain("<question_about_runs>");
    const listed = (await agent.get(`/api/builder/chats?pipelineId=${pipelineId}`).expect(200)).body as BuilderChatView[];
    expect(listed).toMatchObject([{ chatId: chat.chatId, readOnly: true }]);
  });

  it("is about a pipeline; any other chat isn't read-only and isn't said to be a question", async () => {
    await agent.post("/api/builder/chats").send({ readOnly: true }).expect(400);
    const pipelineId = await createPipeline();
    const chat = (await agent.post("/api/builder/chats").send({ pipelineId }).expect(201)).body as BuilderChatView;
    expect(chat.readOnly).toBe(false);
    llm.answer(callTools({ name: "edit_part", input: { summary: "Other news", part: "news", edits: [{ op: "set", at: "steps.tell.with.text", value: "Other news" }] } }), say("Changed."));
    const changed = await send(chat.chatId, "Say other news.");
    expect(toolResults(llm.requests[1])[0]).not.toMatchObject({ is_error: true });
    expect(changed.messages.at(-1)?.proposal).toMatchObject({ status: "open" });
    expect(userText(llm.requests[0])).not.toContain("<question_about_runs>");
  });
});
