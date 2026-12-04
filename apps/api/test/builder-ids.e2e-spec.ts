import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type BuilderChatView, type CompiledDefinition, type PipelineDetailView } from "@realentity/storm-shared";
import { NotFoundException } from "@nestjs/common";
import type request from "supertest";
import { callTools, planFor, say, ScriptedChat, statePlan, toolResults } from "./support/scripted-chat";
import { AppDraftsService } from "../src/builder/app-drafts.service";
import { PrismaService } from "../src/database/prisma.service";
import { createTestApp, type TestApp } from "./support/test-app";

const READING = {
  name: "Reading list",
  icon: "book",
  types: { Book: { key: "url", title: "title", fields: { url: { type: "url", required: true }, title: { type: "text", required: true } } } },
};
const FILMS = {
  name: "Films",
  icon: "star",
  types: { Film: { key: "url", title: "title", fields: { url: { type: "url", required: true }, title: { type: "text", required: true } } } },
};
const FEED = {
  name: "Book feed",
  app: "Reading list",
  policy: { allowedDomains: ["books.example.org"] },
  steps: [
    { id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } },
    { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "Book" } },
  ],
};
const edit = (part: string, at: string, value: unknown) =>
  callTools({ name: "edit_part", input: { summary: "Renamed", part, edits: [{ op: "set", at, value }] } });
const proposeApp = (app: unknown, pipelines: unknown[]) => callTools({ name: "propose_app", input: { summary: "Books", app, pipelines } });

// M72-T10: what a chat's change is a version of, it is by id, never by a name: a rename keeps it, and another App's or
// pipeline's name is refused, never taken for it.
describe("the builder's Apps and pipelines, by id (M72-T10)", () => {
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

  const send = async (chatId: string, text: string) =>
    (await agent.post(`/api/builder/chats/${chatId}/messages`).send({ text }).expect(200)).body as BuilderChatView;
  const save = (chat: BuilderChatView, answers: object = {}) =>
    agent.post(`/api/builder/chats/${chat.chatId}/messages/${chat.messages.at(-1)!.messageId}/save-app`).send(answers);
  const newApp = async (definition: object) => (await agent.post("/api/apps").send({ source: JSON.stringify(definition) }).expect(201)).body as AppDetailView;
  const newPipeline = async (definition: object) =>
    (await agent.post("/api/pipelines").send({ source: JSON.stringify(definition) }).expect(201)).body as PipelineDetailView;
  const aboutApp = async (appId: string) => (await agent.post("/api/builder/chats").send({ appId }).expect(201)).body as BuilderChatView;
  /** A new chat whose plan of a new App was stated: the next message may build it. */
  const plannedChat = async () => {
    const chat = (await agent.post("/api/builder/chats").send({}).expect(201)).body as BuilderChatView;
    llm.first(...statePlan(planFor({ name: "Reading list", types: ["Book"] }, "Book feed")));
    await send(chat.chatId, "I have an idea.");
    return chat;
  };
  const apps = async () => (await db.client.app.findMany({ select: { appId: true, name: true }, orderBy: { name: "asc" } })).map((a) => ({ ...a }));
  const pipelines = async () => db.client.pipeline.findMany({ select: { pipelineId: true, name: true }, orderBy: { name: "asc" } });

  it("an App renamed in its chat is that App, under its new name: no second App", async () => {
    const app = await newApp(READING);
    llm.answer(edit("Reading list", "name", "Reading log"), say("Renamed."));
    const chat = await aboutApp(app.appId);
    const answered = await send(chat.chatId, "Call it Reading log.");
    // The card says by id what it changes: that App, under its name now.
    expect(answered.messages.at(-1)!.appProposal!.app).toMatchObject({ name: "Reading log", isNew: false, appId: app.appId, nameNow: "Reading list" });

    await save(answered).expect(201);
    expect(await apps()).toEqual([{ appId: app.appId, name: "Reading log" }]);
  });

  it("a rename to another App's name is refused, and that App stays as it is", async () => {
    const app = await newApp(READING);
    const films = await newApp(FILMS);
    llm.answer(edit("Reading list", "name", "Films"), say("It can't be called that."));
    const chat = await aboutApp(app.appId);
    const answered = await send(chat.chatId, "Call it Films.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining('name: "Films" is another App of yours: give this one another name') as unknown });
    expect(answered.messages.at(-1)!.appProposal).toBeNull();
    expect(((await agent.get(`/api/apps/${films.appId}`).expect(200)).body as AppDetailView).version).toBe(1);
  });

  it("in a chat about an App, another of the user's Apps isn't written whole", async () => {
    const app = await newApp(READING);
    await newApp(FILMS);
    const films = { ...FILMS, types: { ...FILMS.types, Series: FILMS.types.Film } };
    llm.answer(callTools({ name: "create_part", input: { summary: "Series too", kind: "app", part: films } }), say("Not here."));
    const chat = await aboutApp(app.appId);
    await send(chat.chatId, "Add series to Films.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining('"Films" is another App of yours: it is changed in a chat about it, not here') as unknown });
  });

  it("a pipeline renamed in its App's chat is that pipeline, under its new name", async () => {
    const app = await newApp(READING);
    const feed = await newPipeline(FEED);
    llm.answer(edit("Book feed", "name", "New books"), say("Renamed."));
    const chat = await aboutApp(app.appId);
    const answered = await send(chat.chatId, "Call the feed New books.");
    expect(answered.messages.at(-1)!.appProposal!.pipelines).toMatchObject([{ name: "New books", isNew: false, pipelineId: feed.pipelineId, nameNow: "Book feed" }]);
    expect(answered.messages.at(-1)!.appProposal!.app).toMatchObject({ appId: app.appId, nameNow: "Reading list" });

    await save(answered).expect(201);
    expect(await pipelines()).toEqual([{ pipelineId: feed.pipelineId, name: "New books" }]);
  });

  it("a pipeline renamed to another of the App's is refused", async () => {
    const app = await newApp(READING);
    await newPipeline(FEED);
    await newPipeline({ ...FEED, name: "Old books" });
    llm.answer(edit("Book feed", "name", "Old books"), say("It can't be called that."));
    await send((await aboutApp(app.appId)).chatId, "Call the feed Old books.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining('"Old books" is another pipeline of this App') as unknown });
  });

  it("a new App's pipeline never takes over a saved pipeline of the same name: the check says so, and Save refuses it", async () => {
    const standalone = await newPipeline({ name: "Book feed", steps: [FEED.steps[0]], policy: FEED.policy });
    const chat = await plannedChat();
    llm.answer(proposeApp(READING, [FEED]), say("Books."), say("Books, still."));
    const answered = await send(chat.chatId, "Agreed.");
    // A new App: its pipeline is new too, though a saved one has its name.
    expect(answered.messages.at(-1)!.appProposal!.pipelines).toMatchObject([{ name: "Book feed", isNew: true, pipelineId: null, nameNow: null }]);
    expect(answered.messages.at(-1)!.appProposal!.app).toMatchObject({ isNew: true, appId: null, nameNow: null });
    expect(standalone.pipelineId).toBeTruthy();
    expect(JSON.stringify(llm.requests.at(-1)!.messages.at(-1))).toContain('\\"Book feed\\" is another pipeline of yours: give this one another name');

    const refused = await save(answered).expect(409);
    expect(JSON.stringify(refused.body)).toContain('\\"Book feed\\" is another pipeline of yours');
    expect(await pipelines()).toEqual([{ pipelineId: standalone.pipelineId, name: "Book feed" }]);
    expect(((await agent.get(`/api/pipelines/${standalone.pipelineId}`).expect(200)).body as PipelineDetailView).currentVersion).toBe(1);
  });

  const edits = (part: string, list: unknown[]) => callTools({ name: "edit_part", input: { summary: "Changed", part, edits: list } });
  const createApp = (part: unknown) => callTools({ name: "create_part", input: { summary: "Another App", kind: "app", part } });
  /** Every tool result the builder was sent in this test. */
  const results = () => llm.requests.flatMap((r) => toolResults(r));
  const lastMessage = (chat: BuilderChatView) => chat.messages.at(-1)!;
  const appOf = async (appId: string) => (await agent.get(`/api/apps/${appId}`).expect(200)).body as AppDetailView;
  /** The Reading list with its Book feed, saved. */
  const savedWithFeed = async () => ({ app: await newApp(READING), feed: await newPipeline(FEED) });

  describe("a change in the chat", () => {
    it("a pipeline renamed in a new App's draft is there once, under its new name", async () => {
      const chat = await plannedChat();
      llm.answer(proposeApp(READING, [FEED]), say("Books."));
      await send(chat.chatId, "Agreed.");
      llm.answer(edits("Book feed", [{ op: "set", at: "name", value: "New books" }]), say("Renamed."), say("Renamed."));
      const answered = await send(chat.chatId, "Call it New books.");
      expect(lastMessage(answered).appProposal!.pipelines.map((p) => p.name)).toEqual(["New books"]);
    });

    it("a new App renamed in its draft takes its pipelines with it, and they are saved in it", async () => {
      const chat = await plannedChat();
      llm.answer(proposeApp(READING, [FEED]), say("Books."));
      await send(chat.chatId, "Agreed.");
      llm.answer(edits("Reading list", [{ op: "set", at: "name", value: "Reading log" }]), say("Renamed."), say("Renamed."));
      const answered = await send(chat.chatId, "Call it Reading log.");
      expect(lastMessage(answered).appProposal).toMatchObject({ app: { name: "Reading log" }, pipelines: [{ name: "Book feed" }] });
      await save(answered).expect(201);
      const [app] = await apps();
      expect((await appOf(app.appId)).pipelines.map((p) => p.name)).toEqual(["Book feed"]);
    });

    it("a saved App renamed in its chat keeps its saved pipelines, checked against it under its new name", async () => {
      const { app, feed } = await savedWithFeed();
      llm.answer(edits("Reading list", [{ op: "set", at: "name", value: "Reading log" }]), say("Renamed."), say("Renamed."));
      const answered = await send((await aboutApp(app.appId)).chatId, "Call it Reading log.");
      expect(results()[0]).toMatchObject({ content: expect.stringContaining('Changes to "Reading list":') as unknown });
      expect(results()[0].is_error).toBeFalsy();
      await save(answered).expect(201);
      expect((await appOf(app.appId)).pipelines).toMatchObject([{ pipelineId: feed.pipelineId }]);
    });

    it("a saved pipeline renamed and changed in the chat isn't checked as it was saved", async () => {
      const { app } = await savedWithFeed();
      llm.answer(
        edits("Reading list", [{ op: "add", at: "types.Novel", value: READING.types.Book }]),
        edits("Book feed", [
          { op: "set", at: "name", value: "New books" },
          { op: "set", at: "steps.save.with.type", value: "Novel" },
        ]),
        edits("Reading list", [{ op: "remove", at: "types.Book" }]),
        say("Novels now."),
        say("Novels now."),
      );
      const answered = await send((await aboutApp(app.appId)).chatId, "Keep novels instead.");
      expect(results().map((r) => r.is_error ?? false)).toEqual([false, false, false]);
      expect(lastMessage(answered).appProposal!.pipelines).toMatchObject([{ name: "New books", isNew: false }]);
    });

    it("a new App made in a chat about another isn't checked against that App's pipelines, nor told what changed in its draft", async () => {
      const { app } = await savedWithFeed();
      llm.answer(edits("Reading list", [{ op: "add", at: "types.Book.fields.year", value: { type: "number" } }]), say("A year."));
      const chat = await aboutApp(app.appId);
      await send(chat.chatId, "Add the year.");
      llm.reset();
      llm.answer(createApp(FILMS), say("Films too."), say("Films too."));
      const answered = await send(chat.chatId, "And an App for films.");
      expect(results()[0].is_error).toBeFalsy();
      expect(results()[0].content).toContain('A new App "Films".');
      expect(results()[0].content).not.toContain("Changed since the draft's last version");
      expect(lastMessage(answered).appProposal!.app).toMatchObject({ name: "Films", isNew: true });
    });

    it("a new pipeline given a saved one's old name in the chat is new, not the renamed one", async () => {
      const { app } = await savedWithFeed();
      const chat = await aboutApp(app.appId);
      llm.answer(edits("Book feed", [{ op: "set", at: "name", value: "New books" }]), say("Renamed."));
      await send(chat.chatId, "Call it New books.");
      const another = { ...FEED, description: "Another feed" };
      llm.answer(callTools({ name: "create_part", input: { summary: "Another", kind: "pipeline", part: another } }), say("Added."), say("Added."));
      const answered = await send(chat.chatId, "Add another Book feed.");
      const proposed = lastMessage(answered).appProposal!.pipelines;
      expect(proposed.find((p) => p.name === "New books")).toMatchObject({ isNew: false });
      expect(proposed.find((p) => p.name === "Book feed")).toMatchObject({ isNew: true });
    });

    it("an old-style pipeline proposal of a saved App is a pipeline's, not its draft's", async () => {
      const { app } = await savedWithFeed();
      const chat = await aboutApp(app.appId);
      llm.answer(edits("Reading list", [{ op: "add", at: "types.Book.fields.year", value: { type: "number" } }]), say("A year."));
      await send(chat.chatId, "Add the year.");
      llm.answer(callTools({ name: "propose_pipeline", input: { summary: "Other books", pipeline: { ...FEED, name: "Other books" } } }), say("Here."), say("Here."));
      const answered = await send(chat.chatId, "And other books.");
      expect(lastMessage(answered).proposal).not.toBeNull();
      expect(lastMessage(answered).appProposal).toBeNull();
    });

    it("a saved pipeline in the draft isn't removed in the chat", async () => {
      const { app } = await savedWithFeed();
      const chat = await aboutApp(app.appId);
      llm.answer(edits("Book feed", [{ op: "add", at: "description", value: "New books" }]), say("Described."));
      await send(chat.chatId, "Describe it.");
      llm.reset();
      llm.answer(callTools({ name: "remove_part", input: { summary: "Gone", part: "Book feed" } }), say("It is saved."), say("It is saved."));
      await send(chat.chatId, "Remove the feed.");
      expect(results()[0]).toMatchObject({ is_error: true, content: expect.stringContaining('"Book feed" is saved: it is deleted on its page, not here.') as unknown });
    });
  });

  // M72-T10 (decided 2026-12-04): Save all, a save of several, asks nothing: what it would ask is kept as held, and said
  it("Save all keeps a pipeline's trigger bound to none so, though a pipeline of its name was saved since", async () => {
    const app = await newApp(READING);
    const after = await newPipeline({
      name: "After the feed",
      app: "Reading list",
      trigger: { on: "run.finished", pipeline: "Book feed" },
      steps: [{ id: "read", type: "data.read", with: { type: "Book" } }],
    });
    await newPipeline(FEED);
    llm.answer(edits("After the feed", [{ op: "add", at: "description", value: "After each feed" }]), say("Described."), say("Described."));
    const answered = await send((await aboutApp(app.appId)).chatId, "Describe it.");
    await save(answered).expect(201);
    const pipeline = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: after.pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.currentVersionId! } });
    expect((version.definition as unknown as CompiledDefinition).refs?.pipelines).toEqual({});
    expect(version.changeSummary).toContain('"Book feed" left with no pipeline, as it was: choose it in the editor');
  });

  describe("drafts, by id", () => {
    const drafts = () => api.app.get(AppDraftsService);
    const userId = async () => (await db.client.user.findFirstOrThrow({ orderBy: { dateCreated: "asc" } })).userId;
    const definitionOf = async (pipelineId: string) => {
      const p = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId } });
      return { versionId: p.currentVersionId!, definition: (await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: p.currentVersionId! } })).definition as unknown as CompiledDefinition };
    };
    /** A change as a chat records it (the chat's own, made for it). */
    const record = async (ids: { appId: string | null; draftId?: string | null; pipelines?: Record<string, string> }, pipelines: CompiledDefinition[] = [], source: object = READING) => {
      const { chatId } = (await agent.post("/api/builder/chats").send({}).expect(201)).body as BuilderChatView;
      const user = await userId();
      const change = { ids: { draftId: null, pipelines: {}, ...ids }, appSource: JSON.stringify(source), pipelines, summary: null };
      return api.app.get(PrismaService).client.$transaction((tx) => drafts().record(tx, user, chatId, null, change));
    };

    it("a change goes to its App's open draft, never to another App's it names, nor to a second one", async () => {
      const reading = await newApp(READING);
      const films = await newApp(FILMS);
      const ofReading = await record({ appId: reading.appId });
      const ofFilms = await record({ appId: films.appId }, [], FILMS);
      expect(await record({ appId: reading.appId })).toBe(ofReading);
      expect(await record({ appId: films.appId, draftId: ofReading }, [], FILMS)).toBe(ofFilms);
      expect(await db.client.appDraftVersion.count({ where: { appDraftId: ofReading } })).toBe(2);
    });

    it("a change of an App that isn't there is refused", async () => {
      await expect(record({ appId: "00000000-0000-4000-8000-000000000000" })).rejects.toThrow(NotFoundException);
    });

    it("a pipeline keeps the version it changes between the draft's versions; one stored before ids gets its id from it", async () => {
      const { app, feed } = await savedWithFeed();
      const first = await definitionOf(feed.pipelineId);
      const draftId = await record({ appId: app.appId, pipelines: { "Book feed": feed.pipelineId } }, [first.definition]);
      await agent.post(`/api/pipelines/${feed.pipelineId}/versions`).send({ source: JSON.stringify({ ...FEED, description: "Saved meanwhile" }) }).expect(201);
      await record({ appId: app.appId, pipelines: { "Book feed": feed.pipelineId } }, [first.definition]);
      const latest = await db.client.appDraftVersion.findFirstOrThrow({ where: { appDraftId: draftId }, orderBy: { version: "desc" } });
      const stored = latest.pipelines as unknown as { pipelineId?: string; baseVersionId: string }[];
      expect(stored[0]).toMatchObject({ pipelineId: feed.pipelineId, baseVersionId: first.versionId });

      // As a version from before M72-T10 stored it: the pipeline it changes is its base version's.
      await db.client.appDraftVersion.update({ where: { appDraftVersionId: latest.appDraftVersionId }, data: { pipelines: stored.map(({ pipelineId: _id, ...rest }) => rest) } });
      expect((await drafts().ofApp(await userId(), app.appId))!.pipelines).toMatchObject([{ pipelineId: feed.pipelineId }]);
    });
  });

  describe("saving a proposal", () => {
    const addYear = async (appId: string) => {
      llm.answer(edits("Reading list", [{ op: "add", at: "types.Book.fields.year", value: { type: "number" } }]), say("A year."));
      return send((await aboutApp(appId)).chatId, "Add the year.");
    };
    const message = (res: request.Response) => (res.body as { message: string }).message;

    it("one saved already is refused, saying so", async () => {
      const app = await newApp(READING);
      const answered = await addYear(app.appId);
      await save(answered).expect(201);
      expect(message(await save(answered).expect(409))).toBe("This proposal was saved");
    });

    it("one whose draft was saved from the Apps page since is refused", async () => {
      const app = await newApp(READING);
      const answered = await addYear(app.appId);
      const [open] = await db.client.appDraft.findMany({ where: { status: "open" } });
      await agent.post(`/api/app-drafts/${open.appDraftId}/save`).send({}).expect(201);
      expect(message(await save(answered).expect(409))).toBe('The draft of "Reading list" was saved since');
    });

    it("one from before drafts doesn't go over the App's open draft", async () => {
      const app = await newApp(READING);
      const answered = await addYear(app.appId);
      const made = await db.client.builderMessage.findUniqueOrThrow({ where: { builderMessageId: lastMessage(answered).messageId } });
      const other = (await agent.post("/api/builder/chats").send({ appId: app.appId }).expect(201)).body as BuilderChatView;
      const { builderMessageId: _id, builderChatId: _chat, ...rest } = made;
      const old = await db.client.builderMessage.create({ data: { ...rest, builderChatId: other.chatId } as never });
      const refused = await agent.post(`/api/builder/chats/${other.chatId}/messages/${old.builderMessageId}/save-app`).send({}).expect(409);
      expect(message(refused)).toBe('A newer draft of "Reading list" is open in another chat');
      expect(await db.client.appDraftVersion.count()).toBe(1);
    });
  });

  it("two chats may each draft a new App of the same name; the second to save is refused, even saving over changes", async () => {
    const first = await plannedChat();
    llm.answer(proposeApp(READING, []), say("Books."));
    const one = await send(first.chatId, "Agreed.");
    const second = await plannedChat();
    llm.answer(proposeApp({ ...READING, types: { Novel: READING.types.Book } }, []), say("Novels."));
    const two = await send(second.chatId, "Agreed.");
    expect((await db.client.appDraft.findMany({ where: { status: "open" } })).length).toBe(2);

    await save(one).expect(201);
    const refused = await save(two, { overChanges: true, breakUses: true }).expect(409);
    expect(JSON.stringify(refused.body)).toContain('\\"Reading list\\" is another App of yours: give this one another name');
    const [saved] = await apps();
    expect(((await agent.get(`/api/apps/${saved.appId}`).expect(200)).body as AppDetailView).version).toBe(1);
  });
});
