import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type BuilderChatView, type SettingsView } from "@realentity/storm-shared";
import type request from "supertest";
import { MAX_CALLS_PER_TURN } from "../src/builder/builder";
import { callTools, PLAN, planFor, say, ScriptedChat, statePlan, type Reply } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";

// M72-T5: what a builder message and a chat may cost. At a limit, and when a call fails, the builder stops, keeps what
// it built and asks. A model without a price has a limit in tokens.

const READING = `title: Reading list
types:
  book:
    key: url
    titleField: title
    fields:
      url: { type: url, required: true }
      title: { type: text, required: true }
`;
const COLLECT = {
  title: "Book feed",
  app: "reading_list",
  policy: { allowedDomains: ["books.example.org"] },
  steps: [
    { id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } },
    { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "book" } },
  ],
};
const { app: _, ...FEED } = { ...COLLECT, title: "Release feed", steps: COLLECT.steps.slice(0, 1) };

const create = (kind: "app" | "pipeline", part: unknown, changes: string | null = null) => callTools({ name: "create_part", input: { summary: "A part", kind, changes, part } });
const read = () => callTools({ name: "list_runs", input: {} });
/** An answer that costs this much. */
const costing =
  (costUsd: number, reply: Reply): Reply =>
  (sent) => {
    const response = reply(sent);
    return { ...response, usage: { ...response.usage, costUsd } };
  };
const unreachable: Reply = () => {
  throw new Error("overloaded");
};
const ended =
  (stopReason: string): Reply =>
  (sent) => ({ ...say("Half an ans")(sent), stopReason });

describe("the builder's budget", () => {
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
    await db.client.appDraft.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.userSetting.updateMany({ data: { builderMessageMaxUsd: null, builderChatMaxUsd: null, builderChatMaxTokens: null } });
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const newChat = async () => (await agent.post("/api/builder/chats").send({}).expect(201)).body as BuilderChatView;
  const post = (chatId: string, text: string) => agent.post(`/api/builder/chats/${chatId}/messages`).send({ text });
  const send = async (chatId: string, text: string) => (await post(chatId, text).expect(200)).body as BuilderChatView;
  const plannedChat = async () => {
    const chat = await newChat();
    llm.first(...statePlan(planFor({ name: "Reading list", types: ["Book"] }, "Book feed", "Release feed")));
    await send(chat.chatId, "I have an idea.");
    llm.requests.length = 0;
    return chat;
  };
  const settings = async (body: object) => (await agent.put("/api/settings").send(body).expect(200)).body as SettingsView;
  const answer = (chat: BuilderChatView) => chat.messages.at(-1)!;
  const saveApp = (chat: BuilderChatView) => agent.post(`/api/builder/chats/${chat.chatId}/messages/${answer(chat).messageId}/save-app`).send({});

  it("a message stops at its limit, what it built kept, checked and saveable; go on continues, with a new message's limit", async () => {
    const chat = await plannedChat();
    llm.answer(costing(0.6, create("app", READING)), costing(0.6, create("pipeline", COLLECT)), say("Never asked."));
    const stopped = await send(chat.chatId, "Agreed.");
    expect(llm.requests).toHaveLength(2);
    expect(answer(stopped)).toMatchObject({
      text: "This message has reached its $1.00 limit. What I've built so far is kept. Should I go on? Say go on, and I'll continue from here.",
      error: null,
      costUsd: 1.2,
      appProposal: { status: "open", pipelines: [{ name: "Book feed" }], check: { errors: [], warnings: [] } },
    });
    expect(stopped).toMatchObject({ costUsd: 1.22, costCapUsd: 5 });

    // What it was told and answered is in the conversation it goes on from.
    llm.answer(costing(0.9, say("That was all of it.")));
    expect(answer(await send(chat.chatId, "go on"))).toMatchObject({ text: "That was all of it.", error: null });
    expect(JSON.stringify(llm.last.messages.at(-2))).toContain("has reached its $1.00 limit");
    expect(llm.last.messages.map((m) => m.role)).toEqual(llm.last.messages.map((_m, i) => (i % 2 === 0 ? "user" : "assistant")));
    await saveApp(stopped).expect(201);
  });

  it("an answer that goes over the limit is the answer: nothing is asked", async () => {
    const chat = await newChat();
    llm.answer(costing(3, say("Here's how it works.")));
    expect(answer(await send(chat.chatId, "How does it work?"))).toMatchObject({ text: "Here's how it works.", error: null });
  });

  it("a pipeline proposed is kept too; with nothing built, what it read is", async () => {
    const chat = await plannedChat();
    llm.answer(costing(1, create("pipeline", FEED)));
    const stopped = await send(chat.chatId, "Agreed.");
    expect(answer(stopped)).toMatchObject({ text: expect.stringContaining("What I've built so far is kept.") as unknown, proposal: { status: "open", check: { errors: [] } } });

    const other = await newChat();
    llm.answer(costing(1, read()));
    expect(answer(await send(other.chatId, "What ran?"))).toMatchObject({
      text: expect.stringMatching(/^This message has reached its \$1\.00 limit\. I haven't built anything in this message\. Should I go on\?/) as unknown,
      error: null,
    });
    llm.answer(say("Nothing ran."));
    await send(other.chatId, "go on");
    expect(JSON.stringify(llm.last.messages)).toContain("so it has no runs");
  });

  it("stopped after a new idea's plan, it asks about the plan: go on isn't offered as the answer to it", async () => {
    const chat = await newChat();
    llm.answer(costing(1, callTools({ name: "state_plan", input: PLAN })));
    const stopped = await send(chat.chatId, "I have an idea.");
    expect(answer(stopped)).toMatchObject({ plan: { version: 1 }, error: null, text: expect.stringMatching(/Tell me if you agree with the plan, or what to change\.$/) as unknown });
    expect(answer(stopped).text).not.toMatch(/go on/i);
  });

  it("a chat stops at its limit, then takes no message until the limit is raised; another chat does", async () => {
    await settings({ builderMessageMaxUsd: 2, builderChatMaxUsd: 1.5 });
    const chat = await plannedChat();
    llm.answer(costing(1.48, create("app", READING)), say("Never asked."));
    const stopped = await send(chat.chatId, "Agreed.");
    expect(llm.requests).toHaveLength(1);
    const limit = "This chat has reached its $1.50 limit.";
    const raise = "To go on here, raise its limit in Settings → AI; or start a new chat.";
    expect(answer(stopped)).toMatchObject({ text: `${limit} What I've built so far is kept. ${raise}`, appProposal: { status: "open" } });
    expect(stopped).toMatchObject({ costUsd: 1.5, costCapUsd: 1.5 });

    const refused = await post(chat.chatId, "go on").expect(409);
    expect((refused.body as { message: string }).message).toBe(`${limit} ${raise}`);
    expect(llm.requests).toHaveLength(1);
    // What it built can still be saved.
    await saveApp(stopped).expect(201);
    llm.answer(say("Hello."));
    expect(answer(await send((await newChat()).chatId, "Hi"))).toMatchObject({ text: "Hello." });

    await settings({ builderChatMaxUsd: 2 });
    llm.answer(say("On we go."));
    expect(answer(await send(chat.chatId, "go on"))).toMatchObject({ text: "On we go." });
  });

  it("a failed message's calls count towards the chat's limit", async () => {
    await settings({ builderMessageMaxUsd: 2, builderChatMaxUsd: 1 });
    const chat = await newChat();
    llm.answer(costing(0.7, read()), unreachable);
    const failed = await send(chat.chatId, "What ran?");
    expect(answer(failed)).toMatchObject({ error: "The builder could not be reached: overloaded", costUsd: 0.7 });
    llm.answer(costing(0.3, read()), say("Never asked."));
    expect(answer(await send(chat.chatId, "Again?")).text).toContain("This chat has reached its $1.00 limit.");
    expect(llm.requests).toHaveLength(3);
  });

  it.each([
    ["the model can't be reached", unreachable, "I had to stop: The builder could not be reached: overloaded."],
    ["its answer is cut off", ended("max_tokens"), "I had to stop: The answer was cut off at the output limit."],
    ["it declines", ended("refusal"), "I had to stop: The model declined to answer this."],
  ])("%s after something was built: that is kept, and the chat goes on", async (_name, failure, why) => {
    const chat = await plannedChat();
    llm.answer(create("app", READING), failure);
    const stopped = await send(chat.chatId, "Agreed.");
    expect(answer(stopped)).toMatchObject({ error: null, text: `${why} What I've built so far is kept. Should I go on? Say go on, and I'll continue from here.`, appProposal: { status: "open", app: { name: "Reading list" } } });
    llm.answer(create("pipeline", COLLECT), say("And its feed."));
    expect(answer(await send(chat.chatId, "go on"))).toMatchObject({ text: "And its feed.", appProposal: { pipelines: [{ name: "Book feed" }] } });
    expect(JSON.stringify(llm.last.messages)).not.toContain("Half an ans");
  });

  it(`more than eight calls in a message; at ${MAX_CALLS_PER_TURN} it stops, what it built kept`, async () => {
    const chat = await plannedChat();
    llm.answer(...Array.from({ length: 12 }, read), create("app", READING), create("pipeline", COLLECT), say("Both, in one message."));
    expect(answer(await send(chat.chatId, "Agreed."))).toMatchObject({ text: "Both, in one message.", appProposal: { pipelines: [{ name: "Book feed" }] } });

    llm.requests.length = 0;
    const cheap = costing(0.001, read());
    llm.answer(costing(0.001, create("pipeline", { ...COLLECT, description: "New books" }, "book_feed")), ...Array.from({ length: MAX_CALLS_PER_TURN }, () => cheap));
    const stopped = await send(chat.chatId, "Describe the feed.");
    expect(llm.requests).toHaveLength(MAX_CALLS_PER_TURN);
    expect(answer(stopped)).toMatchObject({
      error: null,
      text: expect.stringMatching(new RegExp(`^I needed more than ${MAX_CALLS_PER_TURN} steps for this message\\. What I've built so far is kept\\.`)) as unknown,
      appProposal: { status: "open" },
    });
  });

  it("a model without a price: only tokens count, as before; what it built is kept", async () => {
    const local = async (chat: BuilderChatView) =>
      db.client.builderChat.update({ where: { builderChatId: chat.chatId }, data: { model: "openai:00000000-0000-4000-8000-00000000e001:qwen3:14b" } });
    await settings({ builderMessageMaxUsd: 0.01, builderChatMaxUsd: 0.01, builderChatMaxTokens: 10_000 });
    const chat = await newChat();
    await local(chat);
    llm.answer(costing(0, callTools({ name: "state_plan", input: PLAN })), costing(0, say("Agreed?")));
    expect(await send(chat.chatId, "I have an idea.")).toMatchObject({ costCapUsd: null, tokenCap: 10_000, tokensUsed: 2200 });

    llm.answer(costing(0, create("app", READING)), ...Array.from({ length: 10 }, () => costing(0, read())));
    const stopped = await send(chat.chatId, "Agreed.");
    expect(stopped.tokensUsed).toBe(11_000);
    expect(answer(stopped)).toMatchObject({ text: expect.stringMatching(/^This chat has reached its token limit\. What I've built so far is kept\./) as unknown, appProposal: { status: "open" } });
    await post(chat.chatId, "go on").expect(409);

    // A model with a price has no limit in tokens.
    await settings({ builderMessageMaxUsd: null, builderChatMaxUsd: null });
    const priced = await newChat();
    await db.client.builderChat.update({ where: { builderChatId: priced.chatId }, data: { tokensUsed: 5_000_000 } });
    llm.answer(say("Hello."));
    expect(answer(await send(priced.chatId, "Hi"))).toMatchObject({ text: "Hello." });
  });

  it("Settings: the defaults, what is set, what is refused, and back to the defaults", async () => {
    expect((await agent.get("/api/settings").expect(200)).body).toMatchObject({ builderMessageMaxUsd: 1, builderChatMaxUsd: 5 });
    expect(await settings({ builderMessageMaxUsd: 0.5, builderChatMaxUsd: 12.25 })).toMatchObject({ builderMessageMaxUsd: 0.5, builderChatMaxUsd: 12.25 });
    for (const value of [0, -1, 1001, "2"]) {
      await agent.put("/api/settings").send({ builderMessageMaxUsd: value }).expect(400);
      await agent.put("/api/settings").send({ builderChatMaxUsd: value }).expect(400);
    }
    expect(await settings({ builderMessageMaxUsd: null, builderChatMaxUsd: null })).toMatchObject({ builderMessageMaxUsd: 1, builderChatMaxUsd: 5 });
  });
});
