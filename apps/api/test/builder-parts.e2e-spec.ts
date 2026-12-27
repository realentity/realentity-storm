import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDraftView, type BuilderChatView, type PipelineDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { parse } from "yaml";
import { callTools, planFor, say, ScriptedChat, statePlan, toolResults } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp, inItsApp } from "./support/in-app";

// M72-T4: the builder works on parts: create_part writes one whole, edit_part changes one at named places (nothing else
// in it changes), read_part shows one as it is now, remove_part takes out one added in the chat. Each change is a
// proposal as before: an App's draft's next version, or a pipeline's.

const READING = `title: Reading list
icon: book
# what I read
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
const FEED = {
  title: "Release feed",
  policy: { allowedDomains: ["releases.example.org"] },
  steps: [{ id: "feed", type: "http.fetch", with: { url: "https://releases.example.org/feed.atom" } }],
};

const create = (kind: "app" | "pipeline", part: unknown, summary = "A part", changes: string | null = null) =>
  callTools({ name: "create_part", input: { summary, kind, changes, part } });
const edit = (part: string, edits: unknown[], summary = "A change") => callTools({ name: "edit_part", input: { summary, part, edits } });

describe("the builder's part tools", () => {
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
  const send = async (chatId: string, text: string, editor?: { source: string }) =>
    (await agent.post(`/api/builder/chats/${chatId}/messages`).send({ text, ...(editor ? { editor } : {}) }).expect(200)).body as BuilderChatView;
  /** A new chat whose plan is stated: the next message answers it, and it may build. */
  const plannedChat = async () => {
    const chat = await newChat();
    llm.first(...statePlan(planFor({ name: "Reading list", types: ["Book"] }, "Book feed")));
    await send(chat.chatId, "I have an idea.");
    llm.requests.length = 0;
    return chat;
  };
  const draftOf = async (chat: BuilderChatView) => {
    const drafts = (await agent.get("/api/app-drafts").expect(200)).body as { draftId: string; name: string }[];
    return (await agent.get(`/api/app-drafts/${drafts.find((d) => d.name === "Reading list")!.draftId}`).expect(200)).body as AppDraftView & { chatIds: string[] };
  };
  const lastAnswer = (chat: BuilderChatView) => chat.messages.at(-1)!;

  it("a new App built part by part: the App, then its pipeline joining its draft; then each changed at a place, nothing else", async () => {
    const chat = await plannedChat();
    llm.answer(create("app", READING, "The reading list"), create("pipeline", COLLECT, "Fills it from the feed"), say("The App and its feed."));
    const built = await send(chat.chatId, "Agreed.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({ content: expect.stringContaining('A new App "Reading list" (reading_list).') as unknown });
    expect(lastAnswer(built).appProposal).toMatchObject({ app: { name: "Reading list", isNew: true }, pipelines: [{ name: "Book feed", isNew: true }] });
    expect(built.plan?.parts).toEqual([
      { kind: "app", acronym: "reading_list", title: "Reading list", status: "built" },
      { kind: "pipeline", acronym: "book_feed", title: "Book feed", status: "built" },
    ]);

    // A field added to the App and the pipeline's url changed: each at its place, the rest (its comment too) kept.
    llm.requests.length = 0;
    llm.answer(
      edit("reading_list", [{ op: "add", at: "types.book.fields.year", value: { type: "number" } }], "Books get their year"),
      edit("book_feed", [{ op: "set", at: "steps.feed.with.url", value: "https://books.example.org/all.atom" }], "The whole feed"),
      say("Year added, and the whole feed."),
    );
    const changed = await send(chat.chatId, "Keep each book's year, and read the whole feed.");
    const results = [toolResults(llm.requests[1])[0], toolResults(llm.requests[2])[0]];
    expect(results[0].content).toMatch(/^Applied: add types\.book\.fields\.year\.\nCompiled\./);
    expect(results[0].content).toContain("Changed since the draft's last version:");
    expect(results[1].content).toMatch(/^Applied: change steps\.feed\.with\.url\.\nCompiled\./);
    const proposal = lastAnswer(changed).appProposal!;
    expect(proposal.app.source).toContain("# what I read");
    expect(parse(proposal.app.source)).toEqual({ ...(parse(READING) as object), types: { book: { ...(parse(READING) as { types: { book: object } }).types.book, fields: { ...(parse(READING) as { types: { book: { fields: object } } }).types.book.fields, year: { type: "number" } } } } });
    expect(proposal.pipelines).toHaveLength(1);
    expect(proposal.pipelines[0].source).toContain("https://books.example.org/all.atom");

    // One version per turn: what the turn ended with.
    const draft = await draftOf(changed);
    expect(draft.version).toBe(2);
    expect(parse(draft.source)).toMatchObject({ types: { book: { fields: { year: { type: "number" } } } } });
  });

  // M74-T2d: title:, never name:; a pipeline names its App by its acronym, never by its title
  it("a part's title is at title, never name; a pipeline's app: is its App's acronym, not its title", async () => {
    const chat = await plannedChat();
    llm.answer(create("app", READING), say("The App."));
    await send(chat.chatId, "Agreed.");
    llm.requests.length = 0;
    llm.answer(
      edit("reading_list", [{ op: "set", at: "name", value: "Books" }]),
      create("pipeline", { ...COLLECT, app: "Reading list" }),
      create("pipeline", { ...COLLECT, app: "reading list" }),
      say("None held."),
    );
    const after = await send(chat.chatId, "Call it Books, and fill it from the feed.");
    const [renamed, byTitle, byItsCase] = [1, 2, 3].map((i) => toolResults(llm.requests[i])[0]);
    expect(renamed).toEqual(expect.objectContaining({ is_error: true, content: 'No edit applied:\n- name: no "name" in the part (there are: title, icon, types)' }));
    // M74-T7b: by its title it is in no App: an App is named by its acronym only, and a title isn't even one.
    expect(byTitle).toEqual(expect.objectContaining({ is_error: true, content: expect.stringMatching(/^It doesn't compile:\n- app: snake_case/) as unknown }));
    expect(byItsCase).toEqual(expect.objectContaining({ is_error: true, content: expect.stringMatching(/^It doesn't compile:\n- app: snake_case/) as unknown }));
    const draft = await draftOf(after);
    expect(draft.version).toBe(1);
    expect(parse(draft.source)).toMatchObject({ title: "Reading list" });

    // A part in the editor written with name: has no title: it is no part.
    llm.requests.length = 0;
    llm.answer(callTools({ name: "read_part", input: { part: "Notes" } }), say("Not there."));
    await send(chat.chatId, "Show me Notes.", { source: "name: Notes\ntypes:\n  note:\n    key: id\n    fields:\n      id: { type: text }\n" });
    expect(toolResults(llm.requests[1])[0]).toEqual(expect.objectContaining({ is_error: true, content: 'No part "Notes" here. The parts, by acronym: "reading_list" ("Reading list").' }));
  });

  it("read_part: a part as it is now; edits that don't apply, or don't compile, come back and change nothing", async () => {
    const chat = await plannedChat();
    llm.answer(create("app", READING), say("The App."));
    await send(chat.chatId, "Agreed.");

    llm.requests.length = 0;
    llm.answer(
      callTools({ name: "read_part", input: { part: "reading_list" } }),
      callTools({ name: "read_part", input: { part: "book_feed" } }),
      edit("reading_list", [{ op: "set", at: "types.book.fields.isbn", value: { type: "text" } }]),
      edit("reading_list", [{ op: "set", at: "types.book.key", value: "isbn" }]),
      say("Neither held."),
    );
    const after = await send(chat.chatId, "Key the books by isbn.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({ content: expect.stringMatching(/^"reading_list" \("Reading list"\) as it is in this chat's draft:\ntitle: Reading list/) as unknown });
    expect(toolResults(llm.requests[2])[0]).toEqual(expect.objectContaining({ is_error: true, content: 'No part "book_feed" here. The parts, by acronym: "reading_list" ("Reading list").' }));
    expect(toolResults(llm.requests[3])[0]).toEqual(
      expect.objectContaining({ is_error: true, content: 'No edit applied:\n- types.book.fields.isbn: no "isbn" in types.book.fields (there are: url, title)' }),
    );
    expect(toolResults(llm.requests[4])[0]).toMatchObject({ is_error: true, content: expect.stringMatching(/^Not changed: with these edits the part doesn't hold\. .*\nIt doesn't hold together:\n- types\.book\.key: "isbn" is not one of the fields/) as unknown });
    expect(lastAnswer(after)).toMatchObject({ appProposal: null, compileErrors: [{ path: "types.book.key" }] });
    expect((await draftOf(after)).version).toBe(1);
  });

  it("remove_part: a pipeline added in the chat's draft taken out; a saved one is deleted on its page", async () => {
    const chat = await plannedChat();
    llm.answer(create("app", READING), create("pipeline", COLLECT), say("The App and its feed."));
    await send(chat.chatId, "Agreed.");
    llm.answer(callTools({ name: "remove_part", input: { summary: "Not needed", part: "book_feed" } }), say("Just the App."));
    const removed = await send(chat.chatId, "No feed after all.");
    expect(toolResults(llm.last)[0].content).toContain('pipeline "Book feed" removed');
    expect(lastAnswer(removed).appProposal?.pipelines).toEqual([]);

    llm.answer(callTools({ name: "remove_part", input: { summary: "x", part: "book_feed" } }), say("Not there."));
    await send(chat.chatId, "Remove the feed.");
    expect(toolResults(llm.last)[0]).toMatchObject({ is_error: true, content: expect.stringContaining("isn't a pipeline added in this chat's draft") as unknown });
  });

  it("a saved App and its pipeline, changed in its chat at named places", async () => {
    const app = (await agent.post("/api/apps").send({ source: READING }).expect(201)).body as { appId: string };
    await agent.post("/api/pipelines").send(inApp(JSON.stringify(COLLECT))).expect(201);
    const chat = await newChat({ appId: app.appId });
    llm.answer(
      edit("reading_list", [{ op: "add", at: "types.book.fields.author", value: { type: "text" } }]),
      edit("book_feed", [{ op: "set", at: "steps[feed].with.url", value: "https://books.example.org/all.atom" }]),
      say("Author added, and the whole feed."),
    );
    const changed = await send(chat.chatId, "Keep the author, and read the whole feed.");
    expect(toolResults(llm.requests[1])[0].content).toContain('Changes to "Reading list":');
    // The saved pipeline, changed from what it is, joins the App's draft: the turn keeps both changes.
    expect(toolResults(llm.requests[2])[0].content).toMatch(/^Applied: change steps\[feed\]\.with\.url\.\nCompiled\./);
    const proposal = lastAnswer(changed).appProposal!;
    expect(parse(proposal.app.source)).toMatchObject({ types: { book: { fields: { author: { type: "text" } } } } });
    expect(proposal.pipelines).toMatchObject([{ name: "Book feed", isNew: false }]);
    expect(proposal.pipelines[0].source).toContain("https://books.example.org/all.atom");

    llm.answer(callTools({ name: "read_part", input: { part: "book_feed" } }), say("There it is."));
    await send(chat.chatId, "Show me the feed.");
    expect(toolResults(llm.last)[0].content).toMatch(/^"book_feed" \("Book feed"\) as it is in this chat's draft:\ntitle: Book feed\nacronym: book_feed\napp: reading_list\n/);
  });

  it("a pipeline's chat: an edit builds on the chat's open proposal; the editor's unsaved draft comes before both", async () => {
    const pipeline = (await agent.post("/api/pipelines").send(inApp(JSON.stringify(FEED))).expect(201)).body as PipelineDetailView;
    const chat = await newChat({ pipelineId: pipeline.pipelineId });
    llm.answer(edit("release_feed", [{ op: "add", at: "description", value: "New releases" }]), say("Described."));
    const first = await send(chat.chatId, "Describe it.");
    expect(lastAnswer(first).proposal).toMatchObject({ status: "open", definition: { description: "New releases" } });

    llm.answer(edit("release_feed", [{ op: "set", at: "steps.feed.with.url", value: "https://releases.example.org/all.atom" }]), say("The whole feed."));
    const second = await send(chat.chatId, "Read the whole feed.");
    expect(lastAnswer(second).proposal).toMatchObject({ definition: { description: "New releases", steps: [{ with: { url: "https://releases.example.org/all.atom" } }] } });

    const unsaved = `title: Release feed\ndescription: Mine, not saved\npolicy: { allowedDomains: [releases.example.org] }\nsteps:\n  - id: feed\n    type: http.fetch\n    with: { url: "https://releases.example.org/feed.atom" }\n`;
    llm.answer(edit("release_feed", [{ op: "add", at: "policy.allowedDomains", value: "cdn.example.org" }]), say("The CDN too."));
    const edited = await send(chat.chatId, "Allow the CDN too.", { source: unsaved });
    expect(toolResults(llm.requests.at(-1)!)[0].content).toMatch(/^Applied: add policy\.allowedDomains\.\nCompiled\./);
    expect(lastAnswer(edited).proposal).toMatchObject({ definition: { description: "Mine, not saved", policy: { allowedDomains: ["releases.example.org", "cdn.example.org"] } } });
  });

  it("two edits in one message with the editor open: the second builds on the first, the unsaved changes kept", async () => {
    const pipeline = (await agent.post("/api/pipelines").send(inApp(JSON.stringify(FEED))).expect(201)).body as PipelineDetailView;
    const chat = await newChat({ pipelineId: pipeline.pipelineId });
    const unsaved = JSON.stringify({ ...FEED, description: "Mine, not saved" });
    llm.answer(
      edit("release_feed", [{ op: "set", at: "steps.feed.with.url", value: "https://releases.example.org/all.atom" }]),
      edit("release_feed", [{ op: "add", at: "policy.allowedDomains", value: "cdn.example.org" }]),
      say("Both."),
    );
    const edited = await send(chat.chatId, "The whole feed, and allow the CDN.", { source: unsaved });
    expect(lastAnswer(edited).proposal).toMatchObject({
      definition: {
        description: "Mine, not saved",
        policy: { allowedDomains: ["releases.example.org", "cdn.example.org"] },
        steps: [{ with: { url: "https://releases.example.org/all.atom" } }],
      },
    });
  });

  it("a pipeline joining its App's draft keeps the App's unsaved changes in the editor", async () => {
    const app = (await agent.post("/api/apps").send({ source: READING }).expect(201)).body as { appId: string };
    await agent.post("/api/pipelines").send(inApp(JSON.stringify(COLLECT))).expect(201);
    const chat = await newChat({ appId: app.appId });
    const unsaved = `${READING}      isbn: { type: text }\n`;
    llm.answer(edit("book_feed", [{ op: "set", at: "steps.feed.with.url", value: "https://books.example.org/all.atom" }]), say("The whole feed."));
    const changed = await send(chat.chatId, "Read the whole feed.", { source: unsaved });
    const proposal = lastAnswer(changed).appProposal!;
    expect(parse(proposal.app.source)).toMatchObject({ types: { book: { fields: { isbn: { type: "text" } } } } });
    expect(proposal.pipelines[0].source).toContain("https://books.example.org/all.atom");
  });

  it("a change that doesn't hold isn't kept, and says so: the next edit starts from the part as it was", async () => {
    const chat = await plannedChat();
    llm.answer(create("app", READING), say("The App."));
    await send(chat.chatId, "Agreed.");
    llm.requests.length = 0;
    llm.answer(
      edit("reading_list", [
        { op: "add", at: "types.book.fields.author", value: { type: "text" } },
        { op: "set", at: "types.book.key", value: "isbn" },
      ]),
      edit("reading_list", [{ op: "add", at: "types.book.fields.year", value: { type: "number" } }]),
      say("The year."),
    );
    const after = await send(chat.chatId, "Add the year.");
    expect(toolResults(llm.requests[1])[0]).toMatchObject({ is_error: true, content: expect.stringMatching(/^Not changed: with these edits the part doesn't hold\. Send them again, fixed/) as unknown });
    const { fields } = (parse(lastAnswer(after).appProposal!.app.source) as { types: { book: { fields: object } } }).types.book;
    expect(Object.keys(fields)).toEqual(["url", "title", "year"]);
  });

  it("a part that fails leaves the ones changed before it in the message", async () => {
    const chat = await plannedChat();
    llm.answer(create("app", READING), create("pipeline", { ...COLLECT, steps: [{ id: "x", type: "no.such" }] }), say("The App; the feed doesn't hold yet."));
    const built = await send(chat.chatId, "Agreed.");
    expect(lastAnswer(built)).toMatchObject({ appProposal: { app: { name: "Reading list" }, pipelines: [] }, compileErrors: [{ path: expect.stringMatching(/^steps/) as unknown }] });
    expect((await draftOf(built)).version).toBe(1);
  });

  it("a version saved since the chat's proposal: the next edit starts from what was saved, not from the older proposal", async () => {
    const pipeline = (await agent.post("/api/pipelines").send(inApp(JSON.stringify(FEED))).expect(201)).body as PipelineDetailView;
    const chat = await newChat({ pipelineId: pipeline.pipelineId });
    llm.answer(edit("release_feed", [{ op: "add", at: "description", value: "From the chat" }]), say("Described."));
    await send(chat.chatId, "Describe it.");
    await agent.post(`/api/pipelines/${pipeline.pipelineId}/versions`).send(inItsApp(pipeline, JSON.stringify({ ...FEED, description: "By hand" }))).expect(201);

    llm.answer(edit("release_feed", [{ op: "add", at: "policy.allowedDomains", value: "cdn.example.org" }]), say("The CDN too."));
    const edited = await send(chat.chatId, "Allow the CDN too.");
    expect(lastAnswer(edited).proposal).toMatchObject({ definition: { description: "By hand", policy: { allowedDomains: ["releases.example.org", "cdn.example.org"] } } });
  });
});
