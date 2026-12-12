import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type BuilderChatView, type PipelineDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { callTools, planFor, say, ScriptedChat, statePlan, toolResults, userText } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

// M72-T6: what the builder changes is held to its plan, in code: the places its changes may touch in the parts that are
// there, the new parts and a new App's types by name (M74-T7c: by acronym, a type by its key). What is beyond it goes
// back once, then is shown as not in the plan.

const READING = `title: Reading list
types:
  book:
    key: url
    titleField: title
    stages: { field: status, initial: new, states: [new, read], moves: [{ from: new, to: [read] }] }
    fields:
      url: { type: url, required: true }
      title: { type: text, required: true }
      author: { type: text }
pages:
  - { list: book, columns: [title, author] }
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
/** A pipeline that sends, so the compiler puts its gate in. */
const replies = (mailbox: string) => ({
  title: "Replies",
  steps: [
    { id: "fetch", type: "email.fetch", with: { mailbox } },
    { id: "draft", type: "email.draftReply", forEach: "{{fetch.messages}}", with: { message: "{{item}}", instruction: "Briefly" } },
    {
      id: "send",
      type: "email.send",
      forEach: "{{fetch.messages}}",
      with: { to: "{{item.from}}", subject: "{{draft.subject}}", body: "{{draft.body}}", inReplyTo: "{{item.messageId}}" },
    },
  ],
  limits: { "email.send": "20/day" },
});
const ADD_YEAR = { op: "add", at: "types.book.fields.year", value: { type: "number" } };
const LABEL = { op: "add", at: "types.book.fields.author.label", value: "Written by" };
const UNLABEL = { op: "remove", at: "types.book.fields.author.label" };
const YEAR = "types.book.fields.year";
const LABELLED = '"reading_list" ("Reading list"): types.book.fields.author.label added';

const create = (kind: "app" | "pipeline", part: unknown, changes: string | null = null) => callTools({ name: "create_part", input: { summary: "A part", kind, changes, part } });
const editing = (part: string, ...edits: unknown[]) => ({ name: "edit_part", input: { summary: "A change", part, edits } });
/** A plan of a change: what it may touch; undefined: not said. */
const changing = (touches: { part: string; at: string[] }[] | undefined, more: object = {}) => ({
  name: "state_plan",
  input: { summary: "The year too.", pipelines: [], changes: ["add the year to Book"], ...(touches ? { touches } : {}), ...more },
});
const inReading = (...at: string[]) => [{ part: "reading_list", at }];

describe("the builder held to its plan", () => {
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

  const newChat = async (body: object = {}) => (await agent.post("/api/builder/chats").send(body).expect(201)).body as BuilderChatView;
  const send = async (chatId: string, text: string, more: object = {}) =>
    (await agent.post(`/api/builder/chats/${chatId}/messages`).send({ text, ...more }).expect(200)).body as BuilderChatView;
  const pipeline = async (definition: object) =>
    (await agent.post("/api/pipelines").send(inApp(JSON.stringify(definition))).expect(201)).body as PipelineDetailView;
  /** The saved App with its feed, and a chat about it. */
  const aboutReading = async () => {
    const { appId } = (await agent.post("/api/apps").send({ source: READING }).expect(201)).body as { appId: string };
    await pipeline(COLLECT);
    return (await newChat({ appId })).chatId;
  };
  const answer = (chat: BuilderChatView) => chat.messages.at(-1)!;
  const checkOf = (chat: BuilderChatView) => (answer(chat).appProposal ?? answer(chat).proposal)?.check;
  const CLEAN = { errors: [], warnings: [] };

  it("only what the plan touches: nothing said, no call more; the App's other parts and Storm's own field don't count", async () => {
    const chatId = await aboutReading();
    const stage = { op: "set", at: "types.book.stages.states", value: ["new", "read", "kept"] };
    llm.answer(callTools(changing(inReading(YEAR, "types.book.stages.states")), editing("reading_list", ADD_YEAR, stage)), say("The year, and kept."));
    const changed = await send(chatId, "Add the year, and a kept stage.");
    expect(checkOf(changed)).toEqual(CLEAN);
    expect(llm.requests).toHaveLength(2);
    expect(changed.plan?.plan.touches).toEqual(inReading(YEAR, "types.book.stages.states"));
  });

  it("what is beyond it goes back once: taken out, the user sees only the second answer", async () => {
    const chatId = await aboutReading();
    llm.answer(callTools(changing(inReading(YEAR)), editing("reading_list", ADD_YEAR, LABEL)), say("Both."), callTools(editing("reading_list", UNLABEL)), say("The year."));
    const changed = await send(chatId, "Add the year.");
    expect(userText(llm.requests[2])).toMatch(/^<check>\nIt fits together\. Nothing was run\.\nNot in the plan\. Take it out/);
    expect(userText(llm.requests[2])).toContain(`- ${LABELLED}\n</check>`);
    expect(answer(changed)).toMatchObject({ text: "The year.", error: null });
    expect(checkOf(changed)).toEqual(CLEAN);
    expect(answer(changed).appProposal?.app.source).not.toContain("Written by");
  });

  it("what is left is shown, only once, and Save all isn't stopped by it", async () => {
    const chatId = await aboutReading();
    llm.answer(callTools(changing(inReading(YEAR)), editing("reading_list", ADD_YEAR, LABEL)), say("Both."), say("The label helps."));
    const changed = await send(chatId, "Add the year.");
    expect(llm.requests).toHaveLength(3);
    expect(checkOf(changed)).toEqual({ ...CLEAN, beyond: [LABELLED] });
    // Kept with the proposal.
    const again = (await agent.get(`/api/builder/chats/${chatId}`).expect(200)).body as BuilderChatView;
    expect(checkOf(again)).toEqual({ ...CLEAN, beyond: [LABELLED] });
    await agent.post(`/api/builder/chats/${chatId}/messages/${answer(changed).messageId}/save-app`).send({}).expect(201);
  });

  it("the check tool says it too, and what it said isn't sent back again", async () => {
    const chatId = await aboutReading();
    llm.answer(callTools(changing(inReading(YEAR)), editing("reading_list", ADD_YEAR, LABEL)), callTools({ name: "check", input: {} }), say("Both."));
    const changed = await send(chatId, "Add the year.");
    expect(toolResults(llm.requests[2])[0].content).toContain(`- ${LABELLED}`);
    expect(llm.requests).toHaveLength(3);
    expect(checkOf(changed)?.beyond).toEqual([LABELLED]);
  });

  it("the plan stated again after a change doesn't take it in; before any, it does", async () => {
    const chatId = await aboutReading();
    const wide = changing(inReading("types"));
    llm.answer(callTools(changing(inReading(YEAR)), editing("reading_list", ADD_YEAR, LABEL)), callTools(wide), say("Both."), say("Both."));
    expect(checkOf(await send(chatId, "Add the year."))?.beyond).toEqual([LABELLED]);

    await agent.post(`/api/app-drafts/${(await db.client.appDraft.findFirstOrThrow()).appDraftId}/discard`).expect(204);
    llm.answer(callTools(changing(inReading(YEAR))), callTools(wide), callTools(editing("reading_list", ADD_YEAR, LABEL)), say("Both."));
    expect(checkOf(await send(chatId, "Add the year, and label the author."))).toEqual(CLEAN);
  });

  it("a plan of changes that doesn't say what it touches isn't kept; with nothing to touch, no part that is there may change", async () => {
    const chatId = await aboutReading();
    llm.answer(callTools(changing(undefined)), say("What else?"));
    const refused = await send(chatId, "Add the year.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("- touches: say every place") as unknown });
    expect(refused.plan).toBeNull();

    // Nor is it the plan a later message builds.
    llm.answer(callTools({ name: "build", input: { summary: "x", parts: [{ kind: "pipeline", acronym: "second_feed", app: "reading_list", needs: "x" }] } }), say("None."), say("None."));
    await send(chatId, "Build it.");
    expect(JSON.stringify(llm.requests.at(-2)!.messages[0])).toContain("<build_part>");
    expect(JSON.stringify(llm.requests.at(-2)!.messages[0])).not.toContain("<plan>");

    llm.answer(callTools(changing([]), editing("reading_list", ADD_YEAR)), say("The year."), say("The year."));
    expect(checkOf(await send(chatId, "Add the year."))?.beyond).toEqual([`"reading_list" ("Reading list"): ${YEAR} added`]);
  });

  it("touches name parts by acronym: a title, or a part that isn't there, isn't kept (M74-T7c)", async () => {
    const chatId = await aboutReading();
    llm.answer(callTools(changing([{ part: "Reading list", at: [YEAR] }])), say("What else?"));
    const refused = await send(chatId, "Add the year.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({
      is_error: true,
      content: expect.stringContaining('never its title. No part "Reading list" here. The parts, by acronym:') as unknown,
    });
    expect(refused.plan).toBeNull();

    for (const part of ["Book feed", "reading_list/nope", "other_app/book_feed"]) {
      llm.answer(callTools(changing([{ part, at: ["description"] }])), say("What else?"));
      expect((await send(chatId, "Describe the feed.")).plan).toBeNull();
      expect(toolResults(llm.requests.at(-1)!)[0]).toMatchObject({ is_error: true, content: expect.stringContaining(`No part "${part}" here.`) as unknown });
      llm.reset();
    }

    // One the plan makes needs no part that is there.
    const made = changing([{ part: "second_feed", at: ["description"] }], { pipelines: [{ acronym: "second_feed", title: "Second feed", trigger: "every day", does: "reads it" }] });
    llm.answer(callTools(made), say("Planned."));
    expect((await send(chatId, "Add a second feed.")).plan?.plan.touches).toEqual([{ part: "second_feed", at: ["description"] }]);
  });

  it("a change without a plan isn't held, nor is a later one to the plan before it", async () => {
    const chatId = await aboutReading();
    llm.answer(callTools(editing("reading_list", LABEL)), say("Labelled."));
    expect(checkOf(await send(chatId, "Label the author."))).toEqual(CLEAN);
    llm.answer(callTools(changing(inReading(YEAR)), editing("reading_list", ADD_YEAR)), say("The year."));
    // Only this message's changes: the label was asked for before it.
    expect(checkOf(await send(chatId, "Add the year."))).toEqual(CLEAN);
    llm.answer(callTools(editing("reading_list", UNLABEL)), say("No label."));
    expect(checkOf(await send(chatId, "No label after all."))).toEqual(CLEAN);
  });

  it("a saved pipeline of the App: held at its places too; a new one by its acronym", async () => {
    const chatId = await aboutReading();
    const url = { op: "set", at: "steps.feed.with.url", value: "https://books.example.org/all.atom" };
    llm.answer(callTools(changing(inReading(YEAR)), editing("reading_list", ADD_YEAR), editing("book_feed", url)), say("Both."), say("Both."));
    expect(checkOf(await send(chatId, "Add the year."))?.beyond).toEqual(['"book_feed" ("Book feed"): steps.feed.with.url changed']);

    const second = { ...COLLECT, title: "Second feed" };
    // Its App's pipeline also as app/pipeline; a planned one by its acronym, under any title.
    const planned = changing([{ part: "reading_list/book_feed", at: ["description"] }], {
      pipelines: [{ acronym: "second_feed", title: "Another feed", trigger: "every day", does: "reads it" }],
    });
    llm.answer(callTools(planned, editing("book_feed", { op: "add", at: "description", value: "New books" })), create("pipeline", second), create("pipeline", { ...second, title: "Third feed" }), say("All."), say("All."));
    expect(checkOf(await send(chatId, "Describe the feed, and add a second one."))?.beyond).toEqual(['the new pipeline "third_feed" ("Third feed")']);
  });

  it("a pipeline's chat: written whole again, only what differs counts, not the gate the compiler puts in", async () => {
    const saved = await pipeline(replies("INBOX"));
    expect(saved.current?.definition.steps.some((step) => step.autoInserted)).toBe(true);
    const { chatId } = await newChat({ pipelineId: saved.pipelineId });
    const planned = (at: string) => changing([{ part: "replies", at: [at] }]);
    const written = (part: object) => ({ name: "create_part", input: { summary: "Another mailbox", kind: "pipeline", changes: "replies", part } });
    llm.answer(callTools(planned("steps.fetch.with.mailbox"), written(replies("Work"))), say("Work."));
    expect(checkOf(await send(chatId, "Read Work."))).toEqual(CLEAN);

    llm.answer(callTools(planned("steps.draft"), written(replies("Archive"))), say("Archive."), say("Archive."));
    expect(checkOf(await send(chatId, "Reply in English."))?.beyond).toEqual(['"replies" ("Replies"): steps.fetch.with.mailbox changed']);

    // Its chat's pipeline under another title is still that one, not a new part: by its acronym (M74-T7c).
    llm.answer(callTools(planned("title"), written({ ...replies("Archive"), title: "Answers" })), say("Renamed."));
    expect(checkOf(await send(chatId, "Call it Answers."))).toEqual(CLEAN);
    llm.answer(callTools(planned("steps.draft"), written({ ...replies("Archive"), title: "My answers" })), say("Renamed."), say("Renamed."));
    expect(checkOf(await send(chatId, "Reply in English."))?.beyond).toEqual(['"replies" ("My answers"): title changed']);
  });

  it("what the user changed in the editor isn't the builder's", async () => {
    const chatId = await aboutReading();
    const edited = READING.replace("author: { type: text }", "author: { type: text, label: Mine }");
    llm.answer(callTools(changing(inReading(YEAR)), editing("reading_list", ADD_YEAR)), say("The year."));
    const changed = await send(chatId, "Add the year.", { editor: { source: edited } });
    expect(checkOf(changed)).toEqual(CLEAN);
    expect(answer(changed).appProposal?.app.source).toContain("label: Mine");
  });

  describe("a new idea, built after its answer", () => {
    const FEED = { ...COLLECT, title: "Book feed" };
    const planned = async () => {
      const { chatId } = await newChat();
      llm.first(...statePlan(planFor({ name: "Reading list", types: ["book"] }, "Book feed")));
      await send(chatId, "I have an idea.");
      llm.requests.length = 0;
      return chatId;
    };

    it("what the plan names: nothing said, whatever their fields", async () => {
      const chatId = await planned();
      llm.answer(create("app", READING), create("pipeline", FEED), say("Built."));
      expect(checkOf(await send(chatId, "Agreed."))).toEqual(CLEAN);
      expect(llm.requests).toHaveLength(3);
      // It is built: what is asked for later isn't held to it.
      llm.answer(create("pipeline", { ...COLLECT, title: "Second feed" }), say("A second one."));
      expect(checkOf(await send(chatId, "And a second feed."))).toEqual(CLEAN);
    });

    it("a type, a pipeline or an App it doesn't name is said; a failed attempt leaves the plan to build", async () => {
      const chatId = await planned();
      // A failed attempt: an App that doesn't hold (M77-T3a: a title alone is one now, a small App).
      llm.answer(create("app", "title: Reading list\ntypes: { book: { fields: {} } }\n"), say("I couldn't."));
      await send(chatId, "Agreed.");
      const more = READING.replace("pages:\n", "  author:\n    key: name\n    fields: { name: { type: text } }\npages:\n");
      llm.answer(create("app", more), create("pipeline", { ...COLLECT, title: "Second feed" }), say("Built."), say("Built."));
      expect(checkOf(await send(chatId, "Try again."))?.beyond).toEqual(['"reading_list" ("Reading list"): the type author', 'the new pipeline "second_feed" ("Second feed")']);

      const other = await planned();
      llm.answer(create("app", READING.replace("Reading list", "Library")), say("Built."), say("Built."));
      expect(checkOf(await send(other, "Agreed."))?.beyond).toEqual(['the new App "library" ("Library")']);
    });

    it("by acronym, never by title: retitled, a planned part is still the one (M74-T7c)", async () => {
      const { chatId } = await newChat();
      const retitled = planFor({ name: { acronym: "reading_list", title: "My books" }, types: [{ acronym: "book", title: "Novel" }] }, { acronym: "book_feed", title: "New novels" });
      llm.first(...statePlan(retitled));
      await send(chatId, "I have an idea.");
      llm.answer(create("app", READING), create("pipeline", FEED), say("Built."));
      expect(checkOf(await send(chatId, "Agreed."))).toEqual(CLEAN);
      expect((await agent.get(`/api/builder/chats/${chatId}`).expect(200)).body).toMatchObject({
        plan: { parts: [{ kind: "app", acronym: "reading_list", title: "My books", status: "built" }, { kind: "pipeline", acronym: "book_feed", title: "New novels", status: "built" }] },
      });
    });

    it("by acronym, never by title: another acronym under its title isn't the one (M74-T7c)", async () => {
      const other = (await newChat()).chatId;
      const titled = planFor({ name: { acronym: "library", title: "Reading list" }, types: [{ acronym: "novel", title: "book" }] }, { acronym: "feed", title: "Book feed" });
      llm.first(...statePlan(titled));
      await send(other, "I have an idea.");
      llm.answer(create("app", READING), create("pipeline", FEED), say("Built."), say("Built."));
      expect(checkOf(await send(other, "Agreed."))?.beyond).toEqual(['the new App "reading_list" ("Reading list")', 'the new pipeline "book_feed" ("Book feed")']);
      expect((await agent.get(`/api/builder/chats/${other}`).expect(200)).body).toMatchObject({
        plan: { parts: [{ acronym: "library", status: "planned" }, { acronym: "feed", status: "planned" }] },
      });
    });

    it("a new App's type by its key, not its title (M74-T7c)", async () => {
      const { chatId } = await newChat();
      llm.first(...statePlan(planFor({ name: "Reading list", types: [{ acronym: "novel", title: "book" }] }, "Book feed")));
      await send(chatId, "I have an idea.");
      llm.answer(create("app", READING), create("pipeline", FEED), say("Built."), say("Built."));
      expect(checkOf(await send(chatId, "Agreed."))?.beyond).toEqual(['"reading_list" ("Reading list"): the type book']);
    });
  });
});
