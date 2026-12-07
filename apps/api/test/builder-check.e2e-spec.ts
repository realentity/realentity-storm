import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDraftConflictView, type BuilderChatView, type PipelineDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { AppDraftsService } from "../src/builder/app-drafts.service";
import { MAX_CALLS_PER_TURN } from "../src/builder/builder";
import { callTools, planFor, say, ScriptedChat, statePlan, toolResults, userText } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";
import { typeIdOf } from "./support/type-ids";

// M72-T4: what the builder changed is checked with what it affects, as Save checks it: when the message ends, and with
// its check tool. Errors go back to it once; warnings are the user's. Nothing is written or run.

const READING = `title: Reading list
types:
  book:
    key: url
    titleField: title
    fields:
      url: { type: url, required: true }
      title: { type: text, required: true }
      author: { type: text }
`;
const WITHOUT_AUTHOR = READING.replace("      author: { type: text }\n", "");
const COLLECT = {
  title: "Book feed",
  app: "reading_list",
  policy: { allowedDomains: ["books.example.org"] },
  steps: [
    { id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } },
    { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "book" } },
  ],
};
const BY_AUTHOR = { title: "By author", app: "reading_list", steps: [{ id: "books", type: "data.read", with: { type: "book", sort: "author" } }] };
/** Another App that reads the books, with their author. */
const REPORT = `title: Report
types:
  note:
    key: id
    fields: { id: { type: text } }
uses:
  book:
    from: { app: reading_list, type: book }
    fields: [title, author]
`;
// M74-T2c1: titles may repeat; what Save refuses is an acronym another has.
const TAKEN = '"book_feed" is the acronym of another pipeline of yours ("Book feed"): give this one another, or leave it out';
/** The feed, asking for the acronym another App's pipeline has (`takeName`). */
const TAKEN_FEED = { ...COLLECT, acronym: "book_feed" };

const create = (kind: "app" | "pipeline", part: unknown, changes: string | null = null) => callTools({ name: "create_part", input: { summary: "A part", kind, changes, part } });
const edit = (part: string, edits: unknown[]) => callTools({ name: "edit_part", input: { summary: "A change", part, edits } });
const removeAuthor = () => edit("Reading list", [{ op: "remove", at: "types.book.fields.author" }]);
const check = () => callTools({ name: "check", input: {} });

describe("the builder's check", () => {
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
  const send = async (chatId: string, text: string) =>
    (await agent.post(`/api/builder/chats/${chatId}/messages`).send({ text }).expect(200)).body as BuilderChatView;
  const plannedChat = async () => {
    const chat = await newChat();
    llm.first(...statePlan(planFor({ name: "Reading list", types: ["Book"] }, "Book feed", "Reading feed", "By author", "Release feed")));
    await send(chat.chatId, "I have an idea.");
    llm.requests.length = 0;
    return chat;
  };
  const install = async (source: string) => ((await agent.post("/api/apps").send({ source }).expect(201)).body as { appId: string }).appId;
  const pipeline = async (definition: object) =>
    (await agent.post("/api/pipelines").send({ source: JSON.stringify(definition) }).expect(201)).body as PipelineDetailView;
  /** Another App has a pipeline with the acronym the builder's will ask for. */
  const takeName = async () => {
    await install(READING.replace("Reading list", "Other list"));
    await pipeline({ ...COLLECT, app: "other_list" });
  };
  const answer = (chat: BuilderChatView) => chat.messages.at(-1)!;
  const saveApp = (chat: BuilderChatView, body: object = {}) =>
    agent.post(`/api/builder/chats/${chat.chatId}/messages/${answer(chat).messageId}/save-app`).send(body);
  /** Every row a check could touch. */
  const rows = async () => ({
    versions: await db.client.appVersion.count(),
    pipelines: await db.client.pipelineVersion.count(),
    drafts: await db.client.appDraftVersion.count(),
    runs: await db.client.run.count(),
  });

  // M74-T2c2: a pipeline's acronym is free among all the user's pipelines; one its text leaves out is made free, as an
  // install's are, and what names it follows: nothing is left bound to none.
  it("a pipeline whose title makes an acronym another App's pipeline has is saved under a free one, what names it bound to it", async () => {
    await takeName();
    const chat = await plannedChat();
    const withButton = `${READING}pages:\n  - list: book\n    actions:\n      - { label: Fetch, run: book_feed }\n`;
    const after = { title: "By author", app: "reading_list", trigger: { on: "run.finished", pipeline: "book_feed" }, steps: [{ id: "read", type: "data.read", with: { type: "book" } }] };
    llm.answer(create("app", withButton), create("pipeline", COLLECT), create("pipeline", after), say("The App, its feed and what follows it."));
    const built = await send(chat.chatId, "Agreed.");
    expect(answer(built).appProposal?.check).toEqual({ errors: [], warnings: [] });
    await saveApp(built).expect(201);

    const app = await db.client.app.findFirstOrThrow({ where: { acronym: "reading_list" } });
    const feed = await db.client.pipeline.findFirstOrThrow({ where: { appId: app.appId, name: "Book feed" } });
    expect(feed.acronym).toBe("book_feed_2");
    const version = await db.client.appVersion.findUniqueOrThrow({ where: { appVersionId: app.currentVersionId! } });
    expect(version.source).toContain("run: book_feed_2");
    expect(version.refs).toEqual({ pipelines: { book_feed_2: feed.pipelineId } });
    const follower = await db.client.pipeline.findFirstOrThrow({ where: { appId: app.appId, name: "By author" } });
    const followed = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: follower.currentVersionId! } });
    expect(followed.definition).toMatchObject({ trigger: { pipeline: "book_feed_2" }, refs: { pipelines: { book_feed_2: feed.pipelineId } } });
  });

  it("what it made fits together: said on its card, no call more", async () => {
    const chat = await plannedChat();
    llm.answer(create("app", READING), create("pipeline", TAKEN_FEED), say("The App and its feed."));
    const built = await send(chat.chatId, "Agreed.");
    expect(answer(built).appProposal?.check).toEqual({ errors: [], warnings: [] });
    expect(llm.requests).toHaveLength(3);
    await saveApp(built).expect(201);
  });

  it("errors go back to the builder, which fixes them: the user sees only its second answer, and Save all saves it", async () => {
    await takeName();
    const chat = await plannedChat();
    llm.answer(
      create("app", READING),
      create("pipeline", TAKEN_FEED),
      say("The App and its feed."),
      callTools({ name: "remove_part", input: { summary: "Taken", part: "Book feed" } }, { name: "create_part", input: { summary: "The feed", kind: "pipeline", changes: null, part: { ...COLLECT, title: "Reading feed" } } }),
      say("The App and its Reading feed."),
    );
    const built = await send(chat.chatId, "Agreed.");
    expect(userText(llm.requests[3])).toMatch(/^<check>\nIt doesn't fit together: Save would refuse it\.\n- /);
    expect(userText(llm.requests[3])).toContain(TAKEN);
    expect(llm.requests).toHaveLength(5);
    expect(answer(built)).toMatchObject({ text: "The App and its Reading feed.", error: null, appProposal: { pipelines: [{ name: "Reading feed" }], check: { errors: [], warnings: [] } } });
    // Only the user's own message is the user's in the chat.
    expect(built.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["I have an idea.", "Agreed."]);
    await saveApp(built).expect(201);

    // The chat goes on from a conversation that has the check in it.
    llm.answer(say("It reads the feed."));
    expect(answer(await send(chat.chatId, "What does it do?"))).toMatchObject({ text: "It reads the feed.", error: null });
  });

  it("only once: what is still wrong is shown, and Save all refuses it for the same reason", async () => {
    await takeName();
    const chat = await plannedChat();
    llm.answer(create("app", READING), create("pipeline", TAKEN_FEED), say("Built."), say("The name is taken."), say("Never asked."));
    const built = await send(chat.chatId, "Agreed.");
    expect(llm.requests).toHaveLength(4);
    expect(answer(built)).toMatchObject({ text: "The name is taken.", appProposal: { check: { errors: [{ path: "", message: TAKEN }], warnings: [] } } });
    const refused = await saveApp(built).expect(409);
    expect((refused.body as { message: string }).message).toBe(`${TAKEN}. Nothing was saved`);
  });

  it("a fix that fails (the model can't be reached, out of calls) keeps what it had made and answered", async () => {
    await takeName();
    const chat = await plannedChat();
    llm.answer(create("app", READING), create("pipeline", TAKEN_FEED), say("Built."), () => {
      throw new Error("overloaded");
    });
    const built = await send(chat.chatId, "Agreed.");
    const kept = { text: "Built.", error: null, appProposal: { pipelines: [{ name: "Book feed" }], check: { errors: [{ message: TAKEN }] } } };
    expect(answer(built)).toMatchObject(kept);
    expect(await db.client.appDraftVersion.count()).toBe(1);

    const other = await plannedChat();
    llm.answer(create("app", READING), create("pipeline", TAKEN_FEED), say("Built."), ...Array.from({ length: MAX_CALLS_PER_TURN - 3 }, () => callTools({ name: "read_part", input: { part: "Book feed" } })));
    expect(answer(await send(other.chatId, "Agreed."))).toMatchObject(kept);
    expect(llm.requests).toHaveLength(MAX_CALLS_PER_TURN);
  });

  it("a check that fails itself loses nothing, and says so without its details", async () => {
    const chat = await plannedChat();
    const failing = jest.spyOn(api.app.get(AppDraftsService), "check").mockRejectedValueOnce(new Error("the database went away"));
    llm.answer(create("app", READING), say("The App."));
    const built = await send(chat.chatId, "Agreed.").finally(() => failing.mockRestore());
    expect(answer(built)).toMatchObject({
      text: "The App.",
      error: null,
      appProposal: { check: { errors: [], warnings: ["It couldn't be checked now. Save checks it before it saves anything."] } },
    });
  });

  it("too few calls left to fix and answer: the errors are only shown", async () => {
    await takeName();
    const chat = await plannedChat();
    const reads = Array.from({ length: MAX_CALLS_PER_TURN - 4 }, () => callTools({ name: "read_part", input: { part: "Reading list" } }));
    llm.answer(create("app", READING), ...reads, create("pipeline", TAKEN_FEED), say("Built."), say("Never asked."));
    const built = await send(chat.chatId, "Agreed.");
    expect(llm.requests).toHaveLength(MAX_CALLS_PER_TURN - 1);
    expect(answer(built)).toMatchObject({ text: "Built.", appProposal: { check: { errors: [{ message: TAKEN }] } } });
  });

  it("out of calls: what it had made is checked too", async () => {
    await takeName();
    const chat = await plannedChat();
    llm.answer(create("app", READING), create("pipeline", TAKEN_FEED), ...Array.from({ length: MAX_CALLS_PER_TURN - 2 }, () => callTools({ name: "read_part", input: { part: "Book feed" } })));
    const built = await send(chat.chatId, "Agreed.");
    expect(answer(built)).toMatchObject({ text: expect.stringContaining("What I've built so far is kept.") as unknown, appProposal: { check: { errors: [{ message: TAKEN }] } } });
  });

  it("the App's saved pipelines as they are now, from a chat that isn't about it", async () => {
    await install(READING);
    await pipeline(BY_AUTHOR);
    const chat = await plannedChat();
    llm.answer(create("app", WITHOUT_AUTHOR, "Reading list"), say("No author."), say("By author needs it."));
    const changed = await send(chat.chatId, "Drop the author from my reading list.");
    expect(answer(changed).appProposal?.check?.errors).toEqual([{ path: expect.stringMatching(/^By author: steps/) as unknown, message: expect.stringContaining("author") as unknown }]);
    const refused = await saveApp(changed).expect(409);
    expect((refused.body as { message: string }).message).toContain('It would break "By author"');
  });

  it("other Apps that read what changes: a warning, no call more; Save all asks, and saves when told", async () => {
    const appId = await install(READING);
    await install(REPORT);
    const chat = await newChat({ appId });
    llm.answer(removeAuthor(), say("No author."));
    const changed = await send(chat.chatId, "Drop the author.");
    expect(llm.requests).toHaveLength(2);
    expect(answer(changed).appProposal?.check).toEqual({
      errors: [],
      warnings: ['"Report" reads its Book (title, author): it has no field "author"'],
    });

    const asked = (await saveApp(changed).expect(409)).body as AppDraftConflictView;
    expect(asked).toMatchObject({ changedSince: [], usedBy: [{ app: "Report", use: "book", fields: ["title", "author"], problems: ['it has no field "author"'] }] });
    expect(asked.message).toContain("Other Apps read what saving");
    expect(await db.client.appVersion.count({ where: { appId } })).toBe(1);
    // A yes to one question isn't a yes to the other.
    await saveApp(changed, { overChanges: true }).expect(409);
    await saveApp(changed, { breakUses: true }).expect(201);
    expect(await db.client.appVersion.count({ where: { appId } })).toBe(2);
  });

  it("what changed since the draft began: a warning from the next message on, asked together with the rest", async () => {
    const appId = await install(READING);
    await install(REPORT);
    const chat = await newChat({ appId });
    llm.answer(removeAuthor(), say("No author."));
    await send(chat.chatId, "Drop the author.");
    await agent.put(`/api/apps/${appId}`).send({ source: `${READING}      isbn: { type: text }\n` }).expect(200);
    llm.answer(edit("Reading list", [{ op: "add", at: "types.book.fields.year", value: { type: "number" } }]), check(), say("The year."));
    const changed = await send(chat.chatId, "Add the year.");
    const warnings = [expect.stringMatching(/^Changed since this draft began: the App: .*isbn/) as unknown, expect.stringContaining('"Report" reads its Book') as unknown];
    expect(answer(changed).appProposal?.check).toEqual({ errors: [], warnings });
    expect(toolResults(llm.last)[0].content).toMatch(/^It fits together\. Nothing was run\.\nFor the user to decide \(say it, change nothing for it\):\n- Changed since/);

    const asked = (await saveApp(changed).expect(409)).body as AppDraftConflictView;
    expect([asked.changedSince.length, asked.usedBy.length]).toEqual([1, 1]);
    const still = (await saveApp(changed, { overChanges: true }).expect(409)).body as AppDraftConflictView;
    expect([still.changedSince.length, still.usedBy.length]).toEqual([0, 1]);
    await saveApp(changed, { overChanges: true, breakUses: true }).expect(201);
  });

  it("an App the draft leaves as it is asks nothing about its uses, though one is broken already", async () => {
    const appId = await install(READING);
    await install(REPORT);
    await pipeline(COLLECT);
    await agent.put(`/api/apps/${appId}`).send({ source: WITHOUT_AUTHOR }).expect(200);
    const chat = await newChat({ appId });
    llm.answer(edit("Book feed", [{ op: "add", at: "description", value: "New books" }]), say("Described."));
    const changed = await send(chat.chatId, "Describe the feed.");
    expect(answer(changed).appProposal?.check).toEqual({ errors: [], warnings: [] });
    await saveApp(changed).expect(201);
  });

  it("the check tool: the draft as it is, nothing written; errors it already gave aren't sent back again", async () => {
    const empty = await newChat();
    llm.answer(check(), say("Nothing yet."));
    await send(empty.chatId, "Check it.");
    expect(toolResults(llm.last)[0].content).toBe("Nothing to check: this chat has no change that isn't saved.");

    await takeName();
    const chat = await plannedChat();
    llm.answer(create("app", READING), create("pipeline", TAKEN_FEED), check(), say("The name Book feed is taken: what should I call it?"), say("Never asked."));
    const built = await send(chat.chatId, "Agreed.");
    expect(toolResults(llm.last)[0]).toMatchObject({ content: `It doesn't fit together: Save would refuse it.\n- ${TAKEN}` });
    expect(llm.requests).toHaveLength(4);
    expect(answer(built)).toMatchObject({ text: "The name Book feed is taken: what should I call it?", appProposal: { check: { errors: [{ message: TAKEN }] } } });

    // Asked in a message that changes nothing: the open draft, and nothing is written.
    const before = await rows();
    llm.answer(check(), say("Still taken."));
    const asked = await send(chat.chatId, "Is it all right now?");
    expect(toolResults(llm.last)[0].content).toContain(TAKEN);
    expect(answer(asked).appProposal).toBeNull();
    expect(await rows()).toEqual(before);
  });

  it("what only a save finds: data that doesn't allow the change, and another pipeline's command", async () => {
    const secret = READING.replace("author: { type: text }", "author: { type: text, encrypted: true }");
    const appId = await install(secret);
    await db.client.dataEntity.create({ data: { appId, typeId: await typeIdOf(db.client, appId, "book"), key: "a", value: {}, mine: { author: "sealed" } } });
    const on = async (definition: object) => {
      const saved = await pipeline(definition);
      await agent.patch(`/api/pipelines/${saved.pipelineId}`).send({ enabled: true }).expect(200);
    };
    const list = (name: string, command: string) => ({ ...BY_AUTHOR, title: name, trigger: { on: "telegram.command", command }, steps: [{ id: "books", type: "data.read", with: { type: "book" } }] });
    await on(list("List books", "books"));
    await on({ ...list("Unrelated", "titles"), app: undefined, steps: COLLECT.steps.slice(0, 1), policy: COLLECT.policy });

    const chat = await newChat({ appId });
    llm.answer(
      edit("Reading list", [{ op: "remove", at: "types.book.fields.author.encrypted" }]),
      edit("List books", [{ op: "set", at: "trigger.command", value: "titles" }]),
      say("Done."),
      say("Both need you."),
    );
    const changed = await send(chat.chatId, "Don't encrypt the author, and call the command titles.");
    expect(answer(changed).appProposal?.check?.errors).toEqual([
      { path: "", message: expect.stringContaining(`/titles is already "Unrelated"'s command`) as unknown },
      { path: "book.author", message: "can't change like this: 1 item has a value. Add a new field instead" },
    ]);
    await saveApp(changed).expect(409);
    expect(await db.client.appVersion.count({ where: { appId } })).toBe(1);
  });

  it("a pipeline of no App: checked as its Save does", async () => {
    const { app: _, ...feed } = { ...COLLECT, title: "Release feed", steps: COLLECT.steps.slice(0, 1) };
    const saved = await pipeline(feed);
    const own = await newChat({ pipelineId: saved.pipelineId });
    llm.answer(edit("Release feed", [{ op: "add", at: "description", value: "New releases" }]), say("Described."));
    expect(answer(await send(own.chatId, "Describe it.")).proposal?.check).toEqual({ errors: [], warnings: [] });

    const chat = await plannedChat();
    // M74-T2c1: its title may repeat; the acronym it asks for is taken.
    llm.answer(create("pipeline", { ...feed, acronym: "release_feed" }), say("The feed."), say("That acronym is taken."));
    const proposed = await send(chat.chatId, "Agreed.");
    const message = '"release_feed" is taken here: an acronym is unique in its scope';
    expect(answer(proposed)).toMatchObject({ text: "That acronym is taken.", proposal: { check: { errors: [{ path: "acronym", message }] } } });
    const refused = await agent.post(`/api/builder/chats/${chat.chatId}/messages/${answer(proposed).messageId}/save`).expect(409);
    expect((refused.body as { message: string }).message).toBe(message);
  });
});
