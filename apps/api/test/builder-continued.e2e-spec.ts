import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type ChatRequest } from "@realentity/storm-llm";
import { type BuilderChatView } from "@realentity/storm-shared";
import type request from "supertest";
import { callTools, planFor, say, ScriptedChat, statePlan, toolResults } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";

// M72-T8: a chat continued, the next day or after many messages: a turn is sent its last three exchanges and where the
// chat stands (its plan with what was decided, and how far its parts are), not the whole transcript. What depends on all
// of it is worked out from all of it.

const NEWS = { title: "Weekly news", steps: [{ id: "tell", type: "notify.telegram", with: { text: "The news" } }] };

describe("a chat continued", () => {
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
    // M77-T3c1: the small Apps its pipelines were saved in.
    await db.client.app.deleteMany({ where: { kind: "USER" } });
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const newChat = async () => ((await agent.post("/api/builder/chats").send({}).expect(201)).body as BuilderChatView).chatId;
  const send = async (chatId: string, text: string) =>
    (await agent.post(`/api/builder/chats/${chatId}/messages`).send({ text }).expect(200)).body as BuilderChatView;
  /** The text of each of the user's messages a call was sent, in order (not the tool results). */
  const usersIn = (sent: ChatRequest) =>
    sent.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content.map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : "")).join(""))
      .filter((text) => text !== "");
  const plan = { ...planFor(null, "Weekly news"), decisions: ["weekly, not daily: one email a week is enough", "no Telegram"] };

  it("is sent its last three exchanges and where it stands, shown again once what showed it isn't among them", async () => {
    const chatId = await newChat();
    llm.answer(...statePlan(plan));
    await send(chatId, "Send me the news each morning.");
    for (const n of [2, 3, 4, 5, 6]) {
      llm.answer(say(`Answer ${n}.`));
      await send(chatId, `Message ${n}.`);
    }
    const [fifth, sixth] = llm.requests.slice(-2).map(usersIn);
    // The fifth: exchanges 2 to 4 and its own message; the second showed where the chat stands, and the Apps.
    expect(fifth.map((text) => text.split("\n").at(-1))).toEqual(["Message 2.", "Message 3.", "Message 4.", "Message 5."]);
    expect(fifth.filter((text) => text.includes("<chat_state>"))).toHaveLength(1);
    expect(fifth[0]).toContain("<chat_state>");
    // The sixth: the second isn't among them, so its own message shows it again, the decisions with it, and the Apps.
    expect(sixth.map((text) => text.split("\n").at(-1))).toEqual(["Message 3.", "Message 4.", "Message 5.", "Message 6."]);
    expect(sixth.join("\n")).not.toContain("each morning");
    expect(sixth.at(-1)).toMatch(/<chat_state>[\s\S]*weekly, not daily: one email a week is enough[\s\S]*no Telegram[\s\S]*<\/chat_state>/);
    expect(sixth.at(-1)).toContain('- Pipeline "weekly_news" ("Weekly news"): planned');
    expect(sixth.join("\n")).toContain("<apps>");
  });

  it("knows a plan was stated though that message isn't sent: it is built, held to it, and the parts show it", async () => {
    const chatId = await newChat();
    llm.answer(...statePlan(plan));
    const planned = await send(chatId, "Send me the news.");
    expect(planned.plan?.plan.decisions).toEqual(plan.decisions);
    for (const n of [2, 3, 4]) {
      llm.answer(say(`Answer ${n}.`));
      await send(chatId, `Message ${n}.`);
    }
    llm.answer(callTools({ name: "create_part", input: { summary: "The weekly news", kind: "pipeline", changes: null, part: NEWS } }), say("Built."));
    const built = await send(chatId, "Build it.");
    // Not refused as a new idea's, whose plan waits for an answer: the plan was stated, four messages before.
    expect(toolResults(llm.requests.at(-1)!)[0]).not.toMatchObject({ is_error: true });
    expect(built.messages.at(-1)).toMatchObject({ text: "Built.", error: null, proposal: { summary: "The weekly news" } });
    expect(built.plan?.parts).toEqual([{ kind: "pipeline", acronym: "weekly_news", title: "Weekly news", status: "built" }]);
  });

  it("a message that failed isn't one of the three", async () => {
    const chatId = await newChat();
    llm.answer(...statePlan(plan));
    await send(chatId, "Send me the news.");
    for (const n of [2, 3]) {
      llm.answer(say(`Answer ${n}.`));
      await send(chatId, `Message ${n}.`);
    }
    llm.answer(() => {
      throw new Error("offline");
    });
    await send(chatId, "Lost.");
    llm.answer(say("Answer 5."));
    await send(chatId, "Message 5.");
    const fifth = usersIn(llm.requests.at(-1)!);
    expect(fifth.map((text) => text.split("\n").at(-1))).toEqual(["Send me the news.", "Message 2.", "Message 3.", "Message 5."]);
  });
});
