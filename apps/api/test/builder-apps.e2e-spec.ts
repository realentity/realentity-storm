import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type AppDriftView, type BuilderChatView, type ChecklistView, type PipelineDetailView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import type request from "supertest";
import { MAX_CALLS_PER_TURN } from "../src/builder/builder";
import { callTools, createAppWith, planFor, propose, say, ScriptedChat, statePlan, toolResults, userText } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";
import { createRows, typeIdOf } from "./support/type-ids";
import { inApp } from "./support/in-app";

/** A reading list, as the builder would propose it: the App, and the pipeline that fills it. */
const READING = {
  title: "Reading list",
  icon: "book",
  types: {
    book: {
      key: "url",
      titleField: "title",
      stages: {
        field: "status",
        initial: "new",
        states: ["new", "reading", "read"],
        moves: [
          { from: "new", to: ["reading"] },
          { from: "reading", to: ["read"] },
        ],
      },
      fields: {
        url: { type: "url", required: true },
        title: { type: "text", required: true },
        author: { type: "text" },
        rating: { type: "number", mine: true },
      },
    },
  },
};
const COLLECT = {
  title: "Book feed",
  app: "reading_list",
  policy: { allowedDomains: ["books.example.org"] },
  steps: [
    { id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } },
    { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "book" } },
  ],
};
/** M74-T7a: the App and its new pipelines, written with the part tools in one call. */
const proposeApp = (app: unknown, pipelines: unknown[], summary = "A reading list", changes: string | null = null) => createAppWith(app, pipelines, summary, changes);

// M34-T1, T2, T3: the builder proposes an App with its pipelines, saved together; changes one from a sentence
describe("the builder and Apps", () => {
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
    // What an earlier suite left: its tests begin with no App of the user's.
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterEach(async () => {
    llm.reset();
    await db.client.builderChat.deleteMany();
    await db.client.appDraft.deleteMany();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const newChat = async (body: object = {}) => (await agent.post("/api/builder/chats").send(body).expect(201)).body as BuilderChatView;
  const send = async (chatId: string, text: string) =>
    (await agent.post(`/api/builder/chats/${chatId}/messages`).send({ text }).expect(200)).body as BuilderChatView;
  /** M70-T1: a new chat whose builder has stated its brief: the next message answers it, and it may propose. */
  const briefedChat = async () => {
    const chat = await newChat();
    llm.first(...statePlan(planFor({ name: "Reading list", types: ["Book"] }, "Book feed", "Second feed")));
    await send(chat.chatId, "I have an idea.");
    llm.requests.length = 0;
    return chat;
  };

  it("T1: an App and its pipeline proposed as one change, its mistakes sent back, then saved together", async () => {
    const wrong = {
      ...COLLECT,
      steps: [COLLECT.steps[0], { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "books" } }],
    };
    // The App holds and is kept; the pipeline that doesn't is sent back, and written again.
    llm.answer(proposeApp(READING, [wrong]), propose(COLLECT, "A reading list"), say("A reading list, filled from the feed."));
    const chat = await briefedChat();
    const answered = await send(chat.chatId, "Keep the books from this feed, and where I am with each.");

    expect(toolResults(llm.requests[1])[0].is_error).toBeFalsy();
    expect(toolResults(llm.requests[1])[1]).toMatchObject({
      is_error: true,
      content: expect.stringContaining('- steps[1].with.type: "Reading list" has no type "books"') as unknown,
    });
    // Shown once, with the chat's first message (the brief's turn).
    expect(JSON.stringify(llm.requests[0].messages)).toContain(String.raw`<apps>\nnone yet\n</apps>`);
    const proposal = answered.messages[3].appProposal!;
    expect(proposal).toMatchObject({
      status: "open",
      summary: "A reading list",
      app: { name: "Reading list", isNew: true },
      pipelines: [{ name: "Book feed", isNew: true }],
    });
    expect(proposal.app.source).toContain("book:");

    const saved = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${answered.messages[3].messageId}/save-app`).expect(201))
      .body as BuilderChatView;
    expect(saved.messages[3].appProposal).toMatchObject({ status: "saved", savedAppId: expect.any(String) as unknown });
    expect(saved.appId).toBe(saved.messages[3].appProposal!.savedAppId);
    const app = (await agent.get(`/api/apps/${saved.appId}`).expect(200)).body as AppDetailView;
    expect(app).toMatchObject({ name: "Reading list", version: 1, pipelines: [{ name: "Book feed" }] });
    await agent.post(`/api/builder/chats/${chat.chatId}/messages/${answered.messages[3].messageId}/save-app`).expect(409);
  });

  // M67-T7: what has to be set up, said on the proposal and, once saved, on the App's checklist
  it("T7: an App from the chat says what it needs set up, before it is saved and on its checklist after", async () => {
    const told = { ...COLLECT, steps: [...COLLECT.steps, { id: "tell", type: "notify.telegram", with: { text: "New books" } }] };
    llm.answer(proposeApp(READING, [told]), say("A reading list that tells you of new books."));
    const chat = await briefedChat();
    const answered = await send(chat.chatId, "Keep the books from this feed and tell me of new ones.");
    const message = answered.messages.at(-1)!;
    expect(message.appProposal!.setup).toEqual(['Telegram, for "Book feed"']);

    const saved = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${message.messageId}/save-app`).expect(201)).body as BuilderChatView;
    const checklist = (await agent.get(`/api/examples/apps/${saved.appId}/checklist`).expect(200)).body as ChecklistView;
    expect(checklist).toMatchObject({ example: null, done: false });
    expect(checklist.items.map((i) => i.label)).toEqual(['Telegram, for "Book feed"', 'Try "Book feed": a dry run, which sends and saves nothing']);
  });

  it("T2:a chat about an App sees it and its pipelines; a change that breaks one it leaves alone is refused", async () => {
    const app = (
      await agent
        .post("/api/apps")
        .send({ source: JSON.stringify(READING) })
        .expect(201)
    ).body as AppDetailView;
    const pipeline = (
      await agent
        .post("/api/pipelines")
        .send(inApp(JSON.stringify(COLLECT)))
        .expect(201)
    ).body as PipelineDetailView;
    const renamed = { ...READING, types: { novel: READING.types.book } };
    const withPublisher = {
      ...READING,
      types: { book: { ...READING.types.book, fields: { ...READING.types.book.fields, publisher: { type: "text" } } } },
    };
    llm.answer(proposeApp(renamed, [], undefined, "reading_list"), proposeApp(withPublisher, [], "Books get their publisher", "reading_list"), say("Added the publisher."));
    const chat = await newChat({ appId: app.appId });
    const answered = await send(chat.chatId, "Add the publisher to books.");

    const seen = userText(llm.requests[0]);
    // M74-T7b: by its acronym, with its title.
    expect(seen).toContain('<current_app acronym="reading_list" title="Reading list">');
    expect(seen).toContain("<app_pipeline>\ntitle: Book feed");
    expect(toolResults(llm.requests[1])[0].content).toContain(
      '"book_feed" (as it is).steps[1].with.type: "Reading list" has no type "book"',
    );
    const proposal = answered.messages[1].appProposal!;
    expect(proposal.app).toMatchObject({ isNew: false, changes: ["book.publisher added (text)"] });

    await agent.post(`/api/builder/chats/${chat.chatId}/messages/${answered.messages[1].messageId}/save-app`).expect(201);
    expect(((await agent.get(`/api/apps/${app.appId}`).expect(200)).body as AppDetailView).version).toBe(2);
    expect(((await agent.get(`/api/pipelines/${pipeline.pipelineId}`).expect(200)).body as PipelineDetailView).currentVersion).toBe(1);
  });

  // M70-T4: proposals in parts, changed in place: the App first, then a pipeline, then a change of the App only
  it("an App proposed in parts: the App, then a pipeline that joins it, then a change that keeps it; each says what changed", async () => {
    const chat = await briefedChat();
    llm.answer(proposeApp(READING, []), say("The App first."));
    const first = (await send(chat.chatId, "Agreed.")).messages.at(-1)!.appProposal!;
    expect(first).toMatchObject({ status: "open", changedSince: null, pipelines: [] });

    // A pipeline of the proposed App: it joins the proposal, which replaces the first one.
    llm.answer(propose(COLLECT, "The feed"), say("Now the feed."));
    const joined = await send(chat.chatId, "Now fill it from the feed.");
    const second = joined.messages.at(-1)!;
    expect(second.proposal).toBeNull();
    expect(second.appProposal).toMatchObject({ app: { name: "Reading list" }, pipelines: [{ name: COLLECT.title }], changedSince: [`pipeline "${COLLECT.title}" added`] });
    expect(joined.messages.filter((m) => m.appProposal).map((m) => m.appProposal!.status)).toEqual(["superseded", "open"]);

    // The App changed, its pipeline left out: it stays, checked against the App as it is now.
    const withIsbn = { ...READING, types: { book: { ...READING.types.book, fields: { ...READING.types.book.fields, isbn: { type: "text" } } } } };
    llm.answer(proposeApp(withIsbn, [], "An ISBN too", "reading_list"), say("Added."));
    const third = (await send(chat.chatId, "Keep the ISBN too.")).messages.at(-1)!.appProposal!;
    expect(third.pipelines.map((p) => p.name)).toEqual([COLLECT.title]);
    expect(third.changedSince).toEqual([expect.stringMatching(/isbn/)]);
    expect(toolResults(llm.last)[0].content).toContain("Changed since the draft's last version:");

    // A change that breaks the pipeline proposed before is sent back, naming it.
    const noBook = { ...READING, types: { novel: READING.types.book } };
    llm.answer(proposeApp(noBook, [], undefined, "reading_list"), say("Hmm."));
    await send(chat.chatId, "Call them novels.");
    expect(toolResults(llm.requests.at(-1)!)[0]).toMatchObject({ is_error: true, content: expect.stringContaining(`"book_feed" (proposed before)`) as unknown });

    // Saved: the App and the pipeline it kept, together.
    const open = (await agent.get(`/api/builder/chats/${chat.chatId}`).expect(200)).body as BuilderChatView;
    const latest = open.messages.filter((m) => m.appProposal?.status === "open").at(-1)!;
    const saved = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${latest.messageId}/save-app`).expect(201)).body as BuilderChatView;
    expect(saved.appId).not.toBeNull();
    expect(await db.client.pipeline.count({ where: { userId, name: COLLECT.title } })).toBe(1);
  });

  // M70-T4 (found by the eval: Hiring lost its pipeline): two proposals in one turn, the second builds on the first
  it("in one turn: the App with its pipeline, then the App alone, then a pipeline: the pipelines proposed earlier in the turn stay", async () => {
    const chat = await briefedChat();
    const withIsbn = { ...READING, types: { book: { ...READING.types.book, fields: { ...READING.types.book.fields, isbn: { type: "text" } } } } };
    const second = { ...COLLECT, title: "Second feed" };
    llm.answer(
      proposeApp(READING, [COLLECT]),
      proposeApp(withIsbn, [], "An ISBN too", "reading_list"),
      propose(second, "Another feed"),
      say("All three."),
    );
    const proposal = (await send(chat.chatId, "Agreed.")).messages.at(-1)!.appProposal!;
    expect(proposal.pipelines.map((p) => p.name).sort()).toEqual([COLLECT.title, second.title]);
    expect(proposal.app.source).toContain("isbn");
    // Nothing was proposed before this turn, so there is nothing to have changed since.
    expect(proposal.changedSince).toBeNull();
  });

  // M70-T4 (found by the eval: Job Search and Server ops lost every part they had proposed)
  it("out of calls after a part was proposed: the part is kept, and the next message goes on from it", async () => {
    const chat = await briefedChat();
    const lookup = () => callTools({ name: "list_examples", input: {} });
    llm.answer(proposeApp(READING, []), ...Array.from({ length: MAX_CALLS_PER_TURN - 1 }, lookup));
    const stopped = (await send(chat.chatId, "Agreed.")).messages.at(-1)!;
    expect(stopped.text).toContain("Say go on");
    expect(stopped.appProposal).toMatchObject({ status: "open", app: { name: "Reading list" }, pipelines: [] });

    llm.answer(propose(COLLECT, "The feed"), say("Now the feed."));
    const next = (await send(chat.chatId, "Go on.")).messages.at(-1)!;
    expect(next.appProposal).toMatchObject({ pipelines: [{ name: COLLECT.title }], changedSince: [`pipeline "${COLLECT.title}" added`] });
  });

  // M70-T3: the builder looks up the examples and the user's Apps, whole, instead of guessing or making a second one
  it("looks up the examples (a list, one whole) and one of my Apps whole, with its pipelines; an unknown one is said so", async () => {
    await agent.post("/api/apps").send({ source: JSON.stringify(READING) }).expect(201);
    await agent.post("/api/pipelines").send(inApp(JSON.stringify(COLLECT))).expect(201);
    llm.answer(
      callTools(
        { name: "list_examples", input: {} },
        { name: "read_example", input: { id: "bills" } },
        { name: "read_example", input: { id: "nothing" } },
        { name: "read_app", input: { app: "reading_list" } },
        { name: "read_app", input: { app: "Reading list" } },
      ),
      say("Bills is close; you have a Reading list already."),
    );
    await send((await newChat()).chatId, "Something like my bills?");
    const [list, example, missing, app, none] = toolResults(llm.last);
    expect(list.content).toMatch(/^hiring: Hiring: .*\(types: .*; pipelines: .*\)$/m);
    expect(example.content).toContain("\npipelines:\n");
    expect(missing).toMatchObject({ is_error: true, content: "No such example: list_examples gives their ids." });
    expect(app.content).toContain("\"rating\":{\"type\":\"number\",\"mine\":true}");
    expect(app.content).toContain(`\n---\ntitle: ${COLLECT.title}`);
    // M74-T7b: by its acronym only: a title is none.
    expect(none).toMatchObject({ is_error: true, content: 'The user has no App of the acronym "Reading list": <apps> lists theirs, each with its acronym (app: …).' });
  });

  it("T3: draft_type shows the builder what a run's step really gave", async () => {
    const pipeline = (
      await agent
        .post("/api/pipelines")
        .send(inApp(JSON.stringify({ ...COLLECT, app: undefined, steps: [COLLECT.steps[0]] })))
        .expect(201)
    ).body as PipelineDetailView;
    const run = await db.client.run.create({
      data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, status: "DONE", trigger: "manual", dryRun: true },
    });
    await db.client.step.create({
      data: {
        runId: run.runId,
        stepKey: "feed",
        type: "http.fetch",
        status: "DONE",
        output: { items: [1, 2].map((n) => ({ url: `https://books.example.org/${n}`, title: `Book ${n}`, publishedAt: `2026-11-0${n}` })) },
      },
    });
    llm.answer(
      callTools({ name: "draft_type", input: { runId: run.runId, stepKey: "feed" } }),
      say("The feed gives url, title and published."),
    );
    await send((await newChat()).chatId, "What does the feed give?");
    expect(toolResults(llm.requests[1])[0].content).toContain("Drafted from 2 item(s):\nItem:\n  key: url");
    // M75-T5: and where each field is, for the mapper.
    expect(toolResults(llm.requests[1])[0].content).toContain(
      "Where each field is in an item (data.mapTo's fields):\nfields:\n  url: url\n  title: title\n  published_at: publishedAt\n",
    );
  });

  // M75-T5
  it("a proposal lists each mapper field by field, before it is saved and after, then with the pipeline it opens in", async () => {
    const mapped = {
      ...COLLECT,
      steps: [
        COLLECT.steps[0],
        { id: "books", type: "data.mapTo", with: { items: "{{feed.items}}", type: "book", fields: { url: "link", title: "title.text", author: "authors[0].name" } } },
        { id: "save", type: "data.save", with: { items: "{{books.items}}", type: "book" } },
      ],
    };
    // Another App's pipeline has its acronym (book_feed): it is saved under a free one, and still found by id.
    await agent
      .post("/api/pipelines")
      .send(inApp(JSON.stringify({ ...COLLECT, app: undefined, steps: [COLLECT.steps[0]] })))
      .expect(201);
    llm.answer(proposeApp(READING, [mapped]), say("A reading list, its books mapped from the feed."));
    const chat = await briefedChat();
    const message = (await send(chat.chatId, "Propose the mapping.")).messages.at(-1)!;
    const fields = [
      { field: "url", path: "link" },
      { field: "title", path: "title.text" },
      { field: "author", path: "authors[0].name" },
    ];
    expect(message.appProposal!.pipelines).toMatchObject([{ name: "Book feed", savedPipelineId: null, mappings: [{ step: "books", type: "book", fields }] }]);
    const saved = (await agent.post(`/api/builder/chats/${chat.chatId}/messages/${message.messageId}/save-app`).expect(201)).body as BuilderChatView;
    const pipeline = await db.client.pipeline.findFirstOrThrow({ where: { userId, name: "Book feed", appId: saved.appId! } });
    expect(pipeline.acronym).toBe("book_feed_2");
    expect(saved.messages.at(-1)!.appProposal!.pipelines).toMatchObject([{ savedPipelineId: pipeline.pipelineId, mappings: [{ step: "books", fields }] }]);
  });

  it("a pipeline the builder proposes in an App compiles against it", async () => {
    await agent
      .post("/api/apps")
      .send({ source: JSON.stringify(READING) })
      .expect(201);
    llm.answer(propose(COLLECT, "The feed"), say("Done."));
    const answered = await send((await briefedChat()).chatId, "Fill my reading list from the feed.");
    // M74-T2c1: by its acronym.
    expect(answered.messages[3].proposal?.definition.app).toBe("reading_list");
  });

  // M34-T4
  it("T4: a field the entities have that their type lacks is suggested, and added as the next version", async () => {
    const app = (
      await agent
        .post("/api/apps")
        .send({ source: JSON.stringify(READING) })
        .expect(201)
    ).body as AppDetailView;
    const typeId = await typeIdOf(db.client, app.appId, "book");
    await createRows(db.client, {
      data: [1, 2, 3].map((n) => ({
        appId: app.appId,
        typeId,
        key: `https://books.example.org/${n}`,
        value: { url: `https://books.example.org/${n}`, title: `Book ${n}`, pages: 100 * n, isbn: `97800000000${n}` },
      })),
    });
    const drift = (await agent.get(`/api/apps/${app.appId}/drift`).expect(200)).body as AppDriftView[];
    expect(drift.map((d) => [d.type, d.field, d.count, d.suggested.type])).toEqual([
      ["book", "isbn", 3, "number"],
      ["book", "pages", 3, "number"],
    ]);
    const added = (await agent.post(`/api/apps/${app.appId}/drift`).send({ type: "book", field: "pages" }).expect(201))
      .body as AppDetailView;
    expect(added).toMatchObject({
      version: 2,
      versions: [expect.objectContaining({ changeSummary: "book.pages added (number)" }), expect.anything()],
    });
    expect(added.source).toContain("pages: { type: number }");
    expect(((await agent.get(`/api/apps/${app.appId}/drift`).expect(200)).body as AppDriftView[]).map((d) => d.field)).toEqual(["isbn"]);
  });
});
