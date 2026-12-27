import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type BuilderChatView, type BuilderTurnView } from "@realentity/storm-shared";
import type request from "supertest";
import { EventsService } from "../src/events/events.service";
import { callTools, planFor, say, ScriptedChat, statePlan, type Reply } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";

// M72-T9: a turn's progress, kept with the chat while it runs (after each call, and when a build begins a part): its
// calls and cost so far, what it is doing, the parts built; none once it is over. It is kept in memory, beside what says
// the chat is being answered: a turn the api stopped in the middle of is gone with it.

const READING = `title: Reading list
types:
  book:
    key: url
    titleField: title
    fields:
      url: { type: url, required: true }
      title: { type: text, required: true }
`;
const NEW_BOOKS = {
  title: "New books",
  app: "reading_list",
  policy: { allowedDomains: ["books.example.org"] },
  steps: [
    { id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } },
    { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "book" } },
  ],
};

describe("a turn as it goes", () => {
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
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const newChat = async () => ((await agent.post("/api/builder/chats").send({}).expect(201)).body as BuilderChatView).chatId;
  const send = async (chatId: string, text: string) =>
    (await agent.post(`/api/builder/chats/${chatId}/messages`).send({ text }).expect(200)).body as BuilderChatView;
  /** What the chat showed while this call was being answered. */
  const seen: (BuilderTurnView | null)[] = [];
  const looking =
    (chatId: () => string, reply: Reply) =>
    async (sent: Parameters<Reply>[0]) => {
      seen.push(((await agent.get(`/api/builder/chats/${chatId()}`).expect(200)).body as BuilderChatView).turn);
      return reply(sent);
    };

  it("shows its calls and cost so far, the part it is building and the parts built; nothing once it is over", async () => {
    const chatId = await newChat();
    llm.answer(...statePlan(planFor({ name: "Reading list", types: ["Book"] }, "New books")));
    await send(chatId, "Keep the new books.");
    seen.length = 0;
    const id = () => chatId;
    const build = callTools({
      name: "build",
      input: {
        summary: "The reading list",
        parts: [
          { kind: "app", acronym: "reading_list", needs: "Books by their page." },
          { kind: "pipeline", acronym: "new_books", app: "reading_list", needs: "The feed." },
        ],
      },
    });
    const create = (kind: string, made: unknown) => callTools({ name: "create_part", input: { summary: "A part", kind, changes: null, part: made } });
    llm.answer(...[build, create("app", READING), say("Books."), create("pipeline", NEW_BOOKS), say("New ones."), say("Both built.")].map((reply) => looking(id, reply)));
    const answered = await send(chatId, "Agreed.");

    expect(answered.messages.at(-1)).toMatchObject({ text: "Both built.", error: null });
    const startedAt = seen[0]?.startedAt;
    expect(seen.map((turn) => turn && { ...turn, startedAt: turn.startedAt === startedAt })).toEqual([
      { startedAt: true, calls: 0, costUsd: 0, tokens: 0, doing: null, built: [] },
      // M74-T7b: a part not made yet by its acronym; once made, by its title.
      { startedAt: true, calls: 1, costUsd: 0.01, tokens: 1100, doing: 'building the App "reading_list"', built: [] },
      { startedAt: true, calls: 2, costUsd: 0.02, tokens: 2200, doing: 'building the App "reading_list"', built: [] },
      { startedAt: true, calls: 3, costUsd: 0.03, tokens: 3300, doing: 'building the pipeline "new_books"', built: ["Reading list"] },
      { startedAt: true, calls: 4, costUsd: 0.04, tokens: 4400, doing: 'building the pipeline "new_books"', built: ["Reading list"] },
      { startedAt: true, calls: 5, costUsd: 0.05, tokens: 5500, doing: null, built: ["Reading list", "New books"] },
    ]);
    // Over: not in the answer, nor in the chat.
    expect(answered.turn).toBeNull();
    expect(((await agent.get(`/api/builder/chats/${chatId}`).expect(200)).body as BuilderChatView).turn).toBeNull();
    expect(answered.messageCapUsd).toEqual(expect.any(Number));
  });

  it("progress that couldn't be kept doesn't stop the turn", async () => {
    const chatId = await newChat();
    const told = jest.spyOn(api.app.get(EventsService), "publish").mockRejectedValueOnce(new Error("The events are down"));
    llm.answer(say("Hello."));
    const answered = await send(chatId, "Hi.");
    expect(answered.messages.at(-1)).toMatchObject({ text: "Hello.", error: null });
    expect(told).toHaveBeenCalled();
    told.mockRestore();
  });

  it("a turn that failed leaves none", async () => {
    const chatId = await newChat();
    llm.answer(() => {
      throw new Error("offline");
    });
    expect((await send(chatId, "Hello.")).turn).toBeNull();
    expect(((await agent.get(`/api/builder/chats/${chatId}`).expect(200)).body as BuilderChatView).turn).toBeNull();
  });
});
