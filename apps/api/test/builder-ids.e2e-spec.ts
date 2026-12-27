import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type BuilderChatView, type CompiledDefinition, type PipelineDetailView } from "@realentity/storm-shared";
import { NotFoundException } from "@nestjs/common";
import type request from "supertest";
import { callTools, createAppWith, planFor, say, ScriptedChat, statePlan, toolResults } from "./support/scripted-chat";
import { AppDraftsService } from "../src/builder/app-drafts.service";
import { PrismaService } from "../src/database/prisma.service";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp, inItsApp } from "./support/in-app";

const READING = {
  title: "Reading list",
  icon: "book",
  types: { book: { key: "url", titleField: "title", fields: { url: { type: "url", required: true }, title: { type: "text", required: true } } } },
};
const FILMS = {
  title: "Films",
  icon: "star",
  types: { film: { key: "url", titleField: "title", fields: { url: { type: "url", required: true }, title: { type: "text", required: true } } } },
};
const FEED = {
  title: "Book feed",
  app: "reading_list",
  policy: { allowedDomains: ["books.example.org"] },
  steps: [
    { id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } },
    { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "book" } },
  ],
};
const edit = (part: string, at: string, value: unknown) =>
  callTools({ name: "edit_part", input: { summary: "Renamed", part, edits: [{ op: "set", at, value }] } });
/** M74-T7a: a new App and its pipelines, written with the part tools in one call. */
const proposeApp = (app: unknown, pipelines: unknown[]) => createAppWith(app, pipelines, "Books");

// M72-T10: what a chat's change is a version of, it is by id, never by a name: a rename keeps it, and another App's or
// pipeline's name is refused, never taken for it.
describe("the builder's Apps and pipelines, by id (M72-T10)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  const llm = new ScriptedChat();

  /** Its tests count every App and pipeline: none left from before, Storm's own made by another spec among them. */
  const clean = async () => {
    await db.client.builderChat.deleteMany();
    await db.client.appDraft.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  };

  beforeAll(async () => {
    api = await createTestApp({ builderLlm: llm });
    agent = await api.signedIn();
    db = createPrismaConnection();
    await clean();
  });

  afterEach(async () => {
    llm.reset();
    await clean();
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
    (await agent.post("/api/pipelines").send(inApp(JSON.stringify(definition))).expect(201)).body as PipelineDetailView;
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
    llm.answer(edit("reading_list", "title", "Reading log"), say("Renamed."));
    const chat = await aboutApp(app.appId);
    const answered = await send(chat.chatId, "Call it Reading log.");
    // The card says by id what it changes: that App, under its name now.
    expect(answered.messages.at(-1)!.appProposal!.app).toMatchObject({ name: "Reading log", isNew: false, appId: app.appId, nameNow: "Reading list" });

    await save(answered).expect(201);
    expect(await apps()).toEqual([{ appId: app.appId, name: "Reading log" }]);
    // M74-T7b: its acronym is the one it had.
    expect((await db.client.app.findUniqueOrThrow({ where: { appId: app.appId } })).acronym).toBe("reading_list");
  });

  // M74-T7b: titles may repeat; the acronym is unique, and never changes.
  it("a rename to another App's title is that App under it; another App's acronym, or a new one, is refused", async () => {
    const app = await newApp(READING);
    const films = await newApp(FILMS);
    llm.answer(edit("reading_list", "acronym", "films"), edit("reading_list", "acronym", "books"), edit("reading_list", "title", "Films"), say("Called Films."));
    const chat = await aboutApp(app.appId);
    const answered = await send(chat.chatId, "Call it Films.");
    expect(results().map((r) => r.is_error === true)).toEqual([true, true, false]);
    expect(results()[0].content).toContain('acronym: an App\'s acronym never changes: this one\'s is "reading_list"');
    expect(results()[1].content).toContain('acronym: an App\'s acronym never changes: this one\'s is "reading_list"');
    expect(lastMessage(answered).appProposal!.app).toMatchObject({ name: "Films", appId: app.appId, nameNow: "Reading list" });
    await save(answered).expect(201);
    expect((await db.client.app.findMany({ select: { appId: true, name: true, acronym: true }, orderBy: { acronym: "asc" } })).map((a) => [a.appId, a.name, a.acronym])).toEqual([
      [films.appId, "Films", "films"],
      [app.appId, "Films", "reading_list"],
    ]);
    expect(((await agent.get(`/api/apps/${films.appId}`).expect(200)).body as AppDetailView).version).toBe(1);
  });

  it("in a chat about an App, another of the user's Apps isn't written whole", async () => {
    const app = await newApp(READING);
    await newApp(FILMS);
    const films = { ...FILMS, types: { ...FILMS.types, series: FILMS.types.film } };
    llm.answer(callTools({ name: "create_part", input: { summary: "Series too", kind: "app", changes: "films", part: films } }), say("Not here."));
    const chat = await aboutApp(app.appId);
    await send(chat.chatId, "Add series to Films.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({
      is_error: true,
      content: 'No App "films" here: this chat is about the App "reading_list" ("Reading list"). Another App is changed in a chat about it.',
    });
    expect((await appOf(app.appId)).version).toBe(1);
  });

  it("a pipeline renamed in its App's chat is that pipeline, under its new name", async () => {
    const app = await newApp(READING);
    const feed = await newPipeline(FEED);
    llm.answer(edit("book_feed", "title", "New books"), say("Renamed."));
    const chat = await aboutApp(app.appId);
    const answered = await send(chat.chatId, "Call the feed New books.");
    expect(answered.messages.at(-1)!.appProposal!.pipelines).toMatchObject([{ name: "New books", isNew: false, pipelineId: feed.pipelineId, nameNow: "Book feed" }]);
    expect(answered.messages.at(-1)!.appProposal!.app).toMatchObject({ appId: app.appId, nameNow: "Reading list" });

    await save(answered).expect(201);
    expect(await pipelines()).toEqual([{ pipelineId: feed.pipelineId, name: "New books" }]);
    // M74-T7b: its acronym is the one it had.
    expect((await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: feed.pipelineId } })).acronym).toBe("book_feed");
  });

  // M74-T7b: titles may repeat: each pipeline is its own by its acronym, which never changes.
  it("a pipeline renamed to another of the App's titles is that pipeline under it; another acronym is refused", async () => {
    const app = await newApp(READING);
    const feed = await newPipeline(FEED);
    const old = await newPipeline({ ...FEED, title: "Old books" });
    llm.answer(edit("book_feed", "acronym", "old_books"), edit("book_feed", "title", "Old books"), say("Called Old books."));
    const answered = await send((await aboutApp(app.appId)).chatId, "Call the feed Old books.");
    expect(results().map((r) => r.is_error === true)).toEqual([true, false]);
    expect(results()[0].content).toContain('a pipeline\'s acronym never changes: this one\'s is "book_feed"');
    expect(lastMessage(answered).appProposal!.pipelines).toMatchObject([{ name: "Old books", isNew: false, pipelineId: feed.pipelineId, nameNow: "Book feed" }]);
    await save(answered).expect(201);
    const both = await db.client.pipeline.findMany({ select: { pipelineId: true, name: true, acronym: true }, orderBy: { acronym: "asc" } });
    expect(both.map((p) => [p.pipelineId, p.name, p.acronym])).toEqual([
      [feed.pipelineId, "Old books", "book_feed"],
      [old.pipelineId, "Old books", "old_books"],
    ]);
  });

  // M74-T2c1: titles may repeat; a saved pipeline is replaced only by a change that names it, by id.
  it("a new App's pipeline never takes over a saved pipeline of the same title: it is a new one beside it", async () => {
    const standalone = await newPipeline({ title: "Book feed", steps: [FEED.steps[0]], policy: FEED.policy });
    const chat = await plannedChat();
    llm.answer(proposeApp(READING, [FEED]), say("Books."));
    const answered = await send(chat.chatId, "Agreed.");
    // A new App: its pipeline is new too, though a saved one has its title.
    expect(answered.messages.at(-1)!.appProposal!.pipelines).toMatchObject([{ name: "Book feed", isNew: true, pipelineId: null, nameNow: null }]);
    expect(answered.messages.at(-1)!.appProposal!.app).toMatchObject({ isNew: true, appId: null, nameNow: null });
    expect(answered.messages.at(-1)!.appProposal!.check).toMatchObject({ errors: [] });

    await save(answered).expect(201);
    const both = await pipelines();
    expect(both.map((p) => p.name)).toEqual(["Book feed", "Book feed"]);
    expect(both.map((p) => p.pipelineId)).toContain(standalone.pipelineId);
    expect(((await agent.get(`/api/pipelines/${standalone.pipelineId}`).expect(200)).body as PipelineDetailView).currentVersion).toBe(1);
  });

  const edits = (part: string, list: unknown[]) => callTools({ name: "edit_part", input: { summary: "Changed", part, edits: list } });
  const createApp = (part: unknown, changes: string | null = null) => callTools({ name: "create_part", input: { summary: "Another App", kind: "app", changes, part } });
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
      llm.answer(edits("book_feed", [{ op: "set", at: "title", value: "New books" }]), say("Renamed."), say("Renamed."));
      const answered = await send(chat.chatId, "Call it New books.");
      expect(lastMessage(answered).appProposal!.pipelines.map((p) => p.name)).toEqual(["New books"]);
      // M74-T7b: a new pipeline renamed keeps the acronym it had in the draft, and is found by it.
      expect(lastMessage(answered).appProposal!.pipelines[0].source).toContain("acronym: book_feed");
      llm.reset();
      llm.answer(callTools({ name: "read_part", input: { part: "book_feed" } }), say("There."));
      await send(chat.chatId, "Show it.");
      expect(results()[0]).toMatchObject({ content: expect.stringMatching(/^"book_feed" \("New books"\) as it is in this chat's draft:/) as unknown });
    });

    it("a new App renamed in its draft takes its pipelines with it, and they are saved in it", async () => {
      const chat = await plannedChat();
      llm.answer(proposeApp(READING, [FEED]), say("Books."));
      await send(chat.chatId, "Agreed.");
      llm.answer(edits("reading_list", [{ op: "set", at: "title", value: "Reading log" }]), say("Renamed."), say("Renamed."));
      const answered = await send(chat.chatId, "Call it Reading log.");
      expect(lastMessage(answered).appProposal).toMatchObject({ app: { name: "Reading log" }, pipelines: [{ name: "Book feed" }] });
      await save(answered).expect(201);
      // M74-T7b: under the acronym it had in its draft.
      expect((await db.client.app.findFirstOrThrow()).acronym).toBe("reading_list");
      const [app] = await apps();
      expect((await appOf(app.appId)).pipelines.map((p) => p.name)).toEqual(["Book feed"]);
    });

    it("a saved App renamed in its chat keeps its saved pipelines, checked against it under its new name", async () => {
      const { app, feed } = await savedWithFeed();
      llm.answer(edits("reading_list", [{ op: "set", at: "title", value: "Reading log" }]), say("Renamed."), say("Renamed."));
      const answered = await send((await aboutApp(app.appId)).chatId, "Call it Reading log.");
      expect(results()[0]).toMatchObject({ content: expect.stringContaining('Changes to "Reading list":') as unknown });
      expect(results()[0].is_error).toBeFalsy();
      await save(answered).expect(201);
      expect((await appOf(app.appId)).pipelines).toMatchObject([{ pipelineId: feed.pipelineId }]);
    });

    it("a saved pipeline renamed and changed in the chat isn't checked as it was saved", async () => {
      const { app } = await savedWithFeed();
      llm.answer(
        edits("reading_list", [{ op: "add", at: "types.novel", value: READING.types.book }]),
        edits("book_feed", [
          { op: "set", at: "title", value: "New books" },
          { op: "set", at: "steps.save.with.type", value: "novel" },
        ]),
        edits("reading_list", [{ op: "remove", at: "types.book" }]),
        say("Novels now."),
        say("Novels now."),
      );
      const answered = await send((await aboutApp(app.appId)).chatId, "Keep novels instead.");
      expect(results().map((r) => r.is_error ?? false)).toEqual([false, false, false]);
      expect(lastMessage(answered).appProposal!.pipelines).toMatchObject([{ name: "New books", isNew: false }]);
    });

    it("a new App isn't made in a chat about another: it gets a chat of its own, and the draft stays as it was", async () => {
      const { app } = await savedWithFeed();
      llm.answer(edits("reading_list", [{ op: "add", at: "types.book.fields.year", value: { type: "number" } }]), say("A year."));
      const chat = await aboutApp(app.appId);
      const year = lastMessage(await send(chat.chatId, "Add the year.")).appProposal!;
      llm.reset();
      llm.answer(createApp(FILMS), say("Start a new chat for films."));
      const answered = await send(chat.chatId, "And an App for films.");
      expect(results()[0]).toMatchObject({ is_error: true, content: expect.stringContaining('This chat is about the App "reading_list" ("Reading list"): a new App is made in a new chat of its own') as unknown });
      expect(lastMessage(answered).appProposal).toBeNull();
      expect(await apps()).toEqual([{ appId: app.appId, name: "Reading list" }]);
      // The draft is the change made before.
      const draft = await db.client.appDraft.findFirstOrThrow({ where: { appId: app.appId, status: "open" }, include: { versions: true } });
      expect(draft.versions).toHaveLength(1);
      expect(draft.versions[0].source).toContain("year");
      expect(year.app.name).toBe("Reading list");
    });

    // M74-T7b: the renamed one keeps its acronym: a new one under its old title needs another.
    it("a new pipeline given a saved one's old title in the chat is new, under an acronym of its own, not the renamed one", async () => {
      const { app } = await savedWithFeed();
      const chat = await aboutApp(app.appId);
      llm.answer(edits("book_feed", [{ op: "set", at: "title", value: "New books" }]), say("Renamed."));
      await send(chat.chatId, "Call it New books.");
      llm.reset();
      const create = (part: object) => ({ name: "create_part", input: { summary: "Another", kind: "pipeline", changes: null, part } });
      const another = { ...FEED, description: "Another feed" };
      llm.answer(callTools(create(another), create({ ...another, acronym: "more_books" })), say("Added."), say("Added."));
      const answered = await send(chat.chatId, "Add another Book feed.");
      expect(results().map((r) => r.is_error === true)).toEqual([true, false]);
      expect(results()[0].content).toContain('"book_feed" is a pipeline of the App "reading_list" already');
      const proposed = lastMessage(answered).appProposal!.pipelines;
      expect(proposed.find((p) => p.name === "New books")).toMatchObject({ isNew: false });
      expect(proposed.find((p) => p.name === "Book feed")).toMatchObject({ isNew: true });
    });

    it("a saved pipeline in the draft isn't removed in the chat", async () => {
      const { app } = await savedWithFeed();
      const chat = await aboutApp(app.appId);
      llm.answer(edits("book_feed", [{ op: "add", at: "description", value: "New books" }]), say("Described."));
      await send(chat.chatId, "Describe it.");
      llm.reset();
      llm.answer(callTools({ name: "remove_part", input: { summary: "Gone", part: "book_feed" } }), say("It is saved."), say("It is saved."));
      await send(chat.chatId, "Remove the feed.");
      expect(results()[0]).toMatchObject({ is_error: true, content: expect.stringContaining('"book_feed" is saved: it is deleted on its page, not here.') as unknown });
    });
  });

  // M72-T10 (decided 2026-12-04): Save all, a save of several, asks nothing: what it would ask is kept as held, and said
  it("Save all keeps a pipeline's trigger bound to none so, though a pipeline of its name was saved since", async () => {
    const app = await newApp(READING);
    const after = await newPipeline({
      title: "After the feed",
      app: "reading_list",
      trigger: { on: "run.finished", pipeline: "book_feed" },
      steps: [{ id: "read", type: "data.read", with: { type: "book" } }],
    });
    await newPipeline(FEED);
    llm.answer(edits("after_the_feed", [{ op: "add", at: "description", value: "After each feed" }]), say("Described."), say("Described."));
    const answered = await send((await aboutApp(app.appId)).chatId, "Describe it.");
    await save(answered).expect(201);
    const pipeline = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: after.pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.currentVersionId! } });
    expect((version.definition as unknown as CompiledDefinition).refs?.pipelines).toEqual({});
    expect(version.changeSummary).toContain('"book_feed" left with no pipeline, as it was: choose it in the editor');
  });

  // M72-T10: a whole write says what it changes (`changes`: its name now; null: new), never found by the name in it.
  describe("a whole write names what it changes", () => {
    const createPipeline = (part: unknown, changes: string | null) =>
      callTools({ name: "create_part", input: { summary: "The feed", kind: "pipeline", changes, part } });
    const refusal = () => results().find((r) => r.is_error === true)?.content;

    it("an App written whole under another name in its chat is that App, renamed: no second App", async () => {
      const { app, feed } = await savedWithFeed();
      llm.answer(createApp({ ...READING, title: "Reading log" }, "reading_list"), say("Renamed."), say("Renamed."));
      const answered = await send((await aboutApp(app.appId)).chatId, "Call it Reading log.");
      expect(refusal()).toBeUndefined();
      expect(lastMessage(answered).appProposal!.app).toMatchObject({ name: "Reading log", isNew: false, appId: app.appId, nameNow: "Reading list" });
      await save(answered).expect(201);
      expect(await apps()).toEqual([{ appId: app.appId, name: "Reading log" }]);
      expect((await appOf(app.appId)).pipelines).toMatchObject([{ pipelineId: feed.pipelineId }]);
    });

    it("a pipeline written whole under another name in its App's chat is that pipeline, renamed", async () => {
      const { app, feed } = await savedWithFeed();
      llm.answer(createPipeline({ ...FEED, title: "New books" }, "book_feed"), say("Renamed."), say("Renamed."));
      const answered = await send((await aboutApp(app.appId)).chatId, "Call the feed New books.");
      expect(refusal()).toBeUndefined();
      expect(lastMessage(answered).appProposal!.pipelines).toMatchObject([{ name: "New books", isNew: false, pipelineId: feed.pipelineId, nameNow: "Book feed" }]);
      await save(answered).expect(201);
      expect(await pipelines()).toEqual([{ pipelineId: feed.pipelineId, name: "New books" }]);
    });

    // M74-T7b: by its acronym, whatever its title is there.
    it("the chat's App by its acronym, under any title it has here: its draft's, as saved, the editor's", async () => {
      const { app } = await savedWithFeed();
      const chat = await aboutApp(app.appId);
      llm.answer(edit("reading_list", "title", "Reading log"), say("Renamed."), say("Renamed."));
      await send(chat.chatId, "Call it Reading log.");
      // Its draft calls it otherwise now: still the draft, gone on with.
      llm.reset();
      const year = { ...READING, title: "Reading log", types: { book: { ...READING.types.book, fields: { ...READING.types.book.fields, year: { type: "number" } } } } };
      llm.answer(createApp(year, "reading_list"), say("A year."), say("A year."));
      const asSaved = await send(chat.chatId, "Add the year.");
      expect(results()[0]).toMatchObject({ content: expect.stringContaining("Changed since the draft's last version") as unknown });
      expect(lastMessage(asSaved).appProposal!.app).toMatchObject({ name: "Reading log", appId: app.appId });

      // Renamed in the designer, not saved: the editor's name is this chat's App too.
      const other = await aboutApp((await newApp({ ...FILMS, title: "Series" })).appId);
      llm.reset();
      llm.answer(edits("series", [{ op: "add", at: "types.film.fields.year", value: { type: "number" } }]), say("A year."), say("A year."));
      const editor = JSON.stringify({ ...FILMS, title: "My series", acronym: "series" });
      const inEditor = (await agent.post(`/api/builder/chats/${other.chatId}/messages`).send({ text: "Add the year.", editor: { source: editor } }).expect(200)).body as BuilderChatView;
      expect(results()[0].is_error).toBeFalsy();
      expect(lastMessage(inEditor).appProposal!.app).toMatchObject({ name: "My series", isNew: false, nameNow: "Series" });
    });

    it("a new App open in the designer, not saved: its chat's App, by the acronym its title makes; a new one besides is refused", async () => {
      const chat = (await agent.post("/api/builder/chats").send({}).expect(201)).body as BuilderChatView;
      const editor = { source: JSON.stringify({ ...FILMS, title: "Notes" }) };
      llm.answer(
        createApp(READING),
        edits("notes", [{ op: "add", at: "types.film.fields.year", value: { type: "number" } }]),
        say("A year."),
        say("A year."),
      );
      const answered = (await agent.post(`/api/builder/chats/${chat.chatId}/messages`).send({ text: "Add the year.", editor }).expect(200)).body as BuilderChatView;
      expect(results().map((r) => r.is_error === true)).toEqual([true, false]);
      expect(results()[0].content).toContain('This chat is about the App "notes" ("Notes"): a new App is made in a new chat of its own');
      expect(lastMessage(answered).appProposal!.app).toMatchObject({ name: "Notes", isNew: true, appId: null });
    });

    it("one that doesn't say what it changes, or names nothing here, is refused, saying what there is", async () => {
      const { app } = await savedWithFeed();
      llm.answer(
        callTools({ name: "create_part", input: { summary: "The App", kind: "app", part: READING } }),
        createApp(READING, "reading_log"),
        createPipeline(FEED, "old_feed"),
        createPipeline(FEED, null),
        say("Nothing."),
      );
      const answered = await send((await aboutApp(app.appId)).chatId, "Tidy it.");
      expect(results().map((r) => [r.is_error, r.content])).toEqual([
        [
          true,
          "create_part needs { summary, kind: app or pipeline, changes, part }: say what it writes again in changes: the part's acronym, or null for a new part (the title written in it is only its title)",
        ],
        [true, 'No App "reading_log" here: this chat is about the App "reading_list" ("Reading list"). Another App is changed in a chat about it.'],
        [true, 'No pipeline "old_feed" in the App "reading_list". Its pipelines: "book_feed". null makes a new one.'],
        [true, '"book_feed" is a pipeline of the App "reading_list" already: to change it, say "changes": "book_feed"; a new one gets another acronym ("acronym": …).'],
      ]);
      expect(lastMessage(answered).appProposal).toBeNull();
    });

    it("a new App's chat: written again, it says so, a rename too; a second new App gets a chat of its own", async () => {
      const chat = await plannedChat();
      llm.answer(createApp(READING), createApp({ ...READING, title: "Reading log" }, "reading_list"), createApp(FILMS), say("Books."), say("Books."));
      const answered = await send(chat.chatId, "Agreed.");
      // After the plan stated when the chat began.
      const made = results().slice(1);
      expect(made.map((r) => r.is_error === true)).toEqual([false, false, true]);
      expect(made[2].content).toContain('This chat is about the App "reading_list" ("Reading log"): a new App is made in a new chat of its own');
      expect(lastMessage(answered).appProposal!.app).toMatchObject({ name: "Reading log", isNew: true, appId: null });
      await save(answered).expect(201);
      expect((await apps()).map((a) => a.name)).toEqual(["Reading log"]);
      // M74-T7b: renamed, it keeps the acronym it was made with.
      expect((await db.client.app.findFirstOrThrow()).acronym).toBe("reading_list");
    });

    it("a pipeline's chat: it is written again by its name, renamed so; a new pipeline gets a chat of its own", async () => {
      const alone = await newPipeline({ title: "Book page", policy: { allowedDomains: ["books.example.org"] }, steps: [{ id: "page", type: "http.fetch", with: { url: "https://books.example.org/" } }] });
      const chat = (await agent.post("/api/builder/chats").send({ pipelineId: alone.pipelineId }).expect(201)).body as BuilderChatView;
      const renamed = { title: "Books page", policy: { allowedDomains: ["books.example.org"] }, steps: [{ id: "page", type: "http.fetch", with: { url: "https://books.example.org/new" } }] };
      llm.answer(createPipeline(renamed, null), createPipeline(renamed, "book_list"), createPipeline(renamed, "book_page"), say("Renamed."), say("Renamed."));
      const answered = await send(chat.chatId, "The new page, and call it Books page.");
      expect(results().map((r) => r.is_error === true)).toEqual([true, true, false]);
      expect(results()[0].content).toBe(
        'This chat is about the pipeline "book_page" ("Book page"): a new pipeline is made in a new chat of its own. To change it (its title too), say "changes": "book_page".',
      );
      expect(results()[1].content).toBe('No pipeline "book_list" here: this chat is about "book_page" ("Book page").');
      const proposal = lastMessage(answered);
      await agent.post(`/api/builder/chats/${chat.chatId}/messages/${proposal.messageId}/save`).expect(200);
      expect(await pipelines()).toEqual([{ pipelineId: alone.pipelineId, name: "Books page" }]);
    });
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
      const draftId = await record({ appId: app.appId, pipelines: { book_feed: feed.pipelineId } }, [first.definition]);
      await agent.post(`/api/pipelines/${feed.pipelineId}/versions`).send(inItsApp(feed, JSON.stringify({ ...FEED, description: "Saved meanwhile" }))).expect(201);
      await record({ appId: app.appId, pipelines: { book_feed: feed.pipelineId } }, [first.definition]);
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
      llm.answer(edits("reading_list", [{ op: "add", at: "types.book.fields.year", value: { type: "number" } }]), say("A year."));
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

  // M74-T7b: every target by its acronym (a pipeline of an App also as app/pipeline), never by its title: titles may repeat.
  describe("targets by acronym", () => {
    const NOVELS = { ...READING, acronym: "novels" };
    const read = (part: string) => callTools({ name: "read_part", input: { part } });
    const readApp = (app: string) => callTools({ name: "read_app", input: { app } });
    /** Two saved Apps titled "Reading list", each with a pipeline titled "Book feed". */
    const twoReadingLists = async () => {
      const reading = await newApp(READING);
      const novels = await newApp(NOVELS);
      const feed = await newPipeline(FEED);
      const novelFeed = await newPipeline({ ...FEED, app: "novels", acronym: "novel_feed" });
      return { reading, novels, feed, novelFeed };
    };

    it("two Apps of the same title: each read, changed and written whole by its own acronym; the other one's isn't here", async () => {
      const { reading, novels } = await twoReadingLists();
      expect([reading.name, novels.name]).toEqual(["Reading list", "Reading list"]);
      llm.answer(
        read("novels"),
        read("reading_list"),
        edits("novels", [{ op: "add", at: "types.book.fields.year", value: { type: "number" } }]),
        createApp(READING, "reading_list"),
        say("Novels have a year."),
        say("Novels have a year."),
      );
      const answered = await send((await aboutApp(novels.appId)).chatId, "Add the year.");
      expect(results().map((r) => r.is_error === true)).toEqual([false, true, false, true]);
      expect(results()[0].content).toMatch(/^"novels" \("Reading list"\) as saved:\n/);
      expect(results()[1].content).toBe(
        'No part "reading_list" here. The parts, by acronym: "novels" ("Reading list"), "novel_feed" ("Book feed").',
      );
      expect(results()[3].content).toBe('No App "reading_list" here: this chat is about the App "novels" ("Reading list"). Another App is changed in a chat about it.');
      expect(lastMessage(answered).appProposal!.app).toMatchObject({ appId: novels.appId, isNew: false });
      await save(answered).expect(201);
      expect((await appOf(novels.appId)).version).toBe(2);
      expect((await appOf(reading.appId)).version).toBe(1);
    });

    it("in a chat about no App: read_app and a whole write of one of the user's Apps by its acronym, a title refused", async () => {
      const { reading, novels } = await twoReadingLists();
      const chat = await plannedChat();
      llm.reset();
      const year = { ...NOVELS, types: { book: { ...READING.types.book, fields: { ...READING.types.book.fields, year: { type: "number" } } } } };
      llm.answer(readApp("Reading list"), readApp("novels"), createApp(year, "Reading list"), createApp(year, "novels"), say("Novels have a year."), say("Novels have a year."));
      const answered = await send(chat.chatId, "Add the year to my novels.");
      expect(results().map((r) => r.is_error === true)).toEqual([true, false, true, false]);
      expect(results()[0].content).toBe('The user has no App of the acronym "Reading list": <apps> lists theirs, each with its acronym (app: …).');
      expect(results()[1].content).toContain("novels");
      expect(results()[1].content).toContain("acronym: novel_feed");
      expect(results()[2].content).toMatch(/^No App "Reading list" here: none of the user's Apps has that acronym \(theirs: "(novels|reading_list)", "(novels|reading_list)"\)\. null makes a new App\.$/);
      expect(lastMessage(answered).appProposal!.app).toMatchObject({ appId: novels.appId, isNew: false });
      expect((await appOf(reading.appId)).version).toBe(1);
    });

    it("a pipeline by its acronym, or as app/pipeline; another App's, a title or an unknown acronym is refused, saying what there is", async () => {
      const { novels, novelFeed } = await twoReadingLists();
      const chat = await aboutApp(novels.appId);
      const feed = (url: string) => ({ ...FEED, app: "novels", title: "Novel feed", steps: [{ ...FEED.steps[0], with: { url } }, FEED.steps[1]] });
      llm.answer(
        edits("Book feed", [{ op: "add", at: "description", value: "By title" }]),
        edits("reading_list/book_feed", [{ op: "add", at: "description", value: "Another App's" }]),
        edits("nope", [{ op: "add", at: "description", value: "Unknown" }]),
        edits("novels/novel_feed", [{ op: "add", at: "description", value: "Novels" }]),
        callTools({ name: "create_part", input: { summary: "Another App's", kind: "pipeline", changes: "reading_list/book_feed", part: feed("https://books.example.org/a.atom") } }),
        callTools({ name: "create_part", input: { summary: "By title", kind: "pipeline", changes: "Book feed", part: feed("https://books.example.org/b.atom") } }),
        callTools({ name: "create_part", input: { summary: "Renamed", kind: "pipeline", changes: "novels/novel_feed", part: feed("https://books.example.org/all.atom") } }),
        say("Novel feed."),
        say("Novel feed."),
      );
      const answered = await send(chat.chatId, "The whole feed, called Novel feed.");
      const parts = 'The parts, by acronym: "novels" ("Reading list"), "novel_feed" ("Book feed").';
      expect(results().map((r) => [r.is_error === true, r.content.split("\n")[0]])).toEqual([
        [true, `No part "Book feed" here. ${parts}`],
        [true, `No part "reading_list/book_feed" here. ${parts}`],
        [true, `No part "nope" here. ${parts}`],
        [false, "Applied: add description."],
        [true, '"reading_list/book_feed" is a pipeline of another App than "novels": it is changed in a chat about that App.'],
        [true, 'No pipeline "Book feed" in the App "novels". Its pipelines: "novel_feed". null makes a new one.'],
        [false, "Compiled. The user sees the App and its pipelines as one proposal with Save all."],
      ]);
      expect(lastMessage(answered).appProposal!.pipelines).toMatchObject([{ name: "Novel feed", isNew: false, pipelineId: novelFeed.pipelineId, nameNow: "Book feed" }]);
      await save(answered).expect(201);
      expect(await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: novelFeed.pipelineId } })).toMatchObject({ name: "Novel feed", acronym: "novel_feed" });
    });

    it("remove_part by acronym, in the draft of one of two Apps of the same title", async () => {
      const { novels } = await twoReadingLists();
      const chat = await aboutApp(novels.appId);
      const extra = { ...FEED, app: "novels", title: "Book feed", acronym: "extra_feed" };
      llm.answer(callTools({ name: "create_part", input: { summary: "Another", kind: "pipeline", changes: null, part: extra } }), say("Added."), say("Added."));
      await send(chat.chatId, "Add another feed.");
      llm.reset();
      llm.answer(
        callTools(
          { name: "remove_part", input: { summary: "x", part: "Book feed" } },
          { name: "remove_part", input: { summary: "x", part: "reading_list/extra_feed" } },
          { name: "remove_part", input: { summary: "x", part: "novels/extra_feed" } },
        ),
        say("Removed."),
        say("Removed."),
      );
      const answered = await send(chat.chatId, "Not that one.");
      expect(results().map((r) => r.is_error === true)).toEqual([true, true, false]);
      expect(results()[0].content).toContain('"Book feed" isn\'t a pipeline added in this chat\'s draft');
      expect(results()[0].content).toContain('This chat\'s draft has: "extra_feed".');
      expect(lastMessage(answered).appProposal!.pipelines).toEqual([]);
    });
  });

  // M74-T2c1: titles may repeat: each is its own App, by its own acronym.
  it("two chats may each draft a new App of the same title; each saves as its own App, the second with an acronym of its own", async () => {
    const first = await plannedChat();
    llm.answer(proposeApp(READING, []), say("Books."));
    const one = await send(first.chatId, "Agreed.");
    const second = await plannedChat();
    llm.answer(proposeApp({ ...READING, types: { novel: READING.types.book } }, []), say("Novels."));
    const two = await send(second.chatId, "Agreed.");
    expect((await db.client.appDraft.findMany({ where: { status: "open" } })).length).toBe(2);

    await save(one).expect(201);
    await save(two).expect(201);
    const saved = await db.client.app.findMany({ orderBy: { dateCreated: "asc" } });
    expect(saved.map((a) => [a.name, a.acronym])).toEqual([
      ["Reading list", "reading_list"],
      ["Reading list", "reading_list_2"],
    ]);
    expect(((await agent.get(`/api/apps/${saved[0].appId}`).expect(200)).body as AppDetailView).version).toBe(1);
  });
});
