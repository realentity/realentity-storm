import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type BuilderChatView } from "@realentity/storm-shared";
import type request from "supertest";
import { MAX_CALLS_PER_PART } from "../src/builder/builder";
import { callTools, say, ScriptedChat, statePlan, toolResults, type Reply } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";

// M72-T5: build makes the parts one after another, each in calls of its own: they see the plan, the App, the part and
// what it needs, not the chat. Their errors stay with them; their cost and calls count as the message's.

const READING = `title: Reading list
types:
  book:
    key: url
    titleField: title
    fields:
      url: { type: url, required: true }
      title: { type: text, required: true }
`;
const pipeline = (name: string, more: object = {}) => ({
  title: name,
  app: "reading_list",
  policy: { allowedDomains: ["books.example.org"] },
  steps: [
    { id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } },
    { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "book" } },
  ],
  ...more,
});
const BROKEN = { steps: [{ id: "x", type: "no.such" }] };
const { app: _, ...ALONE } = pipeline("Release feed", { steps: pipeline("x").steps.slice(0, 1) });
const PLAN = {
  summary: "A reading list, from two feeds.",
  app: { acronym: "reading_list", title: "Reading list", types: [{ acronym: "book", title: "Book", about: "a book", fields: ["title"] }] },
  pipelines: [
    { acronym: "new_books", title: "New books", trigger: "every day", does: "reads the new books" },
    { acronym: "old_books", title: "Old books", trigger: "every week", does: "reads the old books" },
  ],
};

// M74-T7b: each part by its acronym, a pipeline's App by its acronym.
const APP = { kind: "app", acronym: "reading_list", needs: "Books by their page." };
const NEW = { kind: "pipeline", acronym: "new_books", app: "reading_list", needs: "The feed at books.example.org/new.atom." };
const OLD = { kind: "pipeline", acronym: "old_books", app: "reading_list", needs: "The old ones." };
const FEED = { kind: "pipeline", acronym: "release_feed", needs: "The releases." };

const build = (...parts: object[]) => callTools({ name: "build", input: { summary: "The reading list", parts } });
const create = (kind: "app" | "pipeline", part: unknown, changes: string | null = null) => callTools({ name: "create_part", input: { summary: "A part", kind, changes, part } });
const edit = (part: string, edits: unknown[]) => callTools({ name: "edit_part", input: { summary: "A change", part, edits } });
const costing =
  (costUsd: number, reply: Reply): Reply =>
  (sent) => {
    const response = reply(sent);
    return { ...response, usage: { ...response.usage, costUsd } };
  };
const unreachable: Reply = () => {
  throw new Error("overloaded");
};
const cutOff: Reply = (sent) => ({ ...say("Half")(sent), stopReason: "max_tokens" });

describe("the builder's build", () => {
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
    llm.first(...statePlan(PLAN));
    const planned = await send(chat.chatId, "My secret idea.");
    llm.requests.length = 0;
    return planned;
  };
  const answer = (chat: BuilderChatView) => chat.messages.at(-1)!;
  const names = (chat: BuilderChatView) => answer(chat).appProposal?.pipelines.map((p) => p.name).sort();
  /** What a call was first told: a part's, its brief. */
  const told = (index: number) => String(llm.requests[index].messages[0].content[0].text);
  /** The result of the build, as the chat's next call got it. */
  const built = (index = -1) => toolResults(llm.requests.at(index)!)[0];

  it("the whole plan in one message, the App first, each part without the chat; the chat keeps only what was built", async () => {
    const chat = await plannedChat();
    expect(chat.plan?.estimate).toEqual({ parts: 3, lowUsd: 0.36, highUsd: 0.6 });
    llm.answer(
      build(OLD, APP, NEW),
      create("app", READING),
      say("It keeps books."),
      create("pipeline", pipeline("Old books")),
      say("It reads the old ones."),
      create("pipeline", pipeline("New books")),
      say("It reads the new ones."),
      say("All three are there."),
    );
    const done = await send(chat.chatId, "Agreed.");
    expect(llm.requests).toHaveLength(8);
    expect([1, 3, 5].map((i) => /Build one part: (.*?)\. Only/.exec(told(i))?.[1])).toEqual([
      'the App "reading_list"',
      'the pipeline "old_books" of the App "reading_list"',
      'the pipeline "new_books" of the App "reading_list"',
    ]);
    // What a part is told: the plan, its App as just made, what it needs; not the chat, nor the other parts.
    expect(told(5)).toContain("A reading list, from two feeds.");
    expect(told(5)).toContain(`<part_app acronym="reading_list">\n${READING}`);
    // M74-T7b: a new part is told the acronym it is written with.
    expect(told(5)).toContain('Its acronym is "new_books": write it so ("acronym": "new_books") and say "app": "reading_list".');
    expect(told(5)).toContain("<needs>\nThe feed at books.example.org/new.atom.\n</needs>");
    expect(told(5)).toContain("<saved_recipes>");
    // The App's build has the pages' format, which the prompt only names; a pipeline's doesn't need it.
    expect(told(1)).toMatch(/<pages_format>\nPage, one of:\n[\s\S]*\n +report: string\n[\s\S]*<\/pages_format>/);
    expect(told(5)).not.toContain("<pages_format>");
    expect(JSON.stringify(llm.requests[5].messages)).not.toMatch(/secret idea|Agreed\.|It reads the old ones/);
    // The same prompt and tools, so they stay cached.
    for (const sent of llm.requests) expect([sent.system, sent.tools]).toEqual([llm.requests[0].system, llm.requests[0].tools]);

    expect(built()).toMatchObject({
      content: 'Built 3 of 3:\n- "reading_list": built. It keeps books.\n- "old_books": built. It reads the old ones.\n- "new_books": built. It reads the new ones.',
    });
    expect(answer(done)).toMatchObject({ text: "All three are there.", costUsd: 0.08, appProposal: { summary: "The reading list", check: { errors: [], warnings: [] } } });
    expect(names(done)).toEqual(["New books", "Old books"]);
    expect(done.plan).toMatchObject({ estimate: null, parts: [{ status: "built" }, { status: "built" }, { status: "built" }] });
    expect(await db.client.appDraftVersion.count()).toBe(1);

    // Later messages don't carry the parts' own conversations.
    llm.answer(say("Every day."));
    await send(chat.chatId, "When does it run?");
    expect(JSON.stringify(llm.last.messages)).not.toMatch(/<build_part>|data\.save/);
    await agent.post(`/api/builder/chats/${chat.chatId}/messages/${answer(done).messageId}/save-app`).send({}).expect(201);
  });

  it("a part's errors go back to that part, not to the chat", async () => {
    const chat = await plannedChat();
    llm.answer(build(APP, NEW), create("app", READING), say("Books."), create("pipeline", pipeline("New books", BROKEN)), create("pipeline", pipeline("New books")), say("Fixed."), say("Done."));
    const done = await send(chat.chatId, "Agreed.");
    expect(toolResults(llm.requests[4])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("no.such") as unknown });
    expect(JSON.stringify(llm.last.messages)).not.toContain("no.such");
    expect(answer(done)).toMatchObject({ compileErrors: null, appProposal: { pipelines: [{ name: "New books" }] } });
  });

  it("a pipeline that can't be built doesn't stop the next one; what isn't built is said", async () => {
    const chat = await plannedChat();
    llm.answer(
      build(APP, NEW, OLD),
      create("app", READING),
      say("Books."),
      create("pipeline", pipeline("New books", BROKEN)),
      say("There is no step for it."),
      create("pipeline", pipeline("Old books")),
      say("The old ones."),
      say("Not the new ones."),
    );
    const done = await send(chat.chatId, "Agreed.");
    expect(built().content).toMatch(/^Built 2 of 3:\n- "reading_list": built\. Books\.\n- "new_books": not built\. There is no step for it\.\n[\s\S]*no\.such[\s\S]*\n- "old_books": built\. The old ones\.\nWhat isn't built isn't done: say so\./);
    expect(names(done)).toEqual(["Old books"]);
    expect(done.plan).toMatchObject({ estimate: { parts: 1 }, parts: [{ status: "built" }, { acronym: "new_books", title: "New books", status: "planned" }, { status: "built" }] });
  });

  it("an App that can't be built: its pipelines aren't begun", async () => {
    const chat = await plannedChat();
    llm.answer(build(NEW, APP), create("app", READING.replace("key: url", "key: isbn")), say("I can't tell the books apart."), say("How do you tell books apart?"));
    const done = await send(chat.chatId, "Agreed.");
    expect(llm.requests).toHaveLength(4);
    expect(built()).toMatchObject({ is_error: true, content: expect.stringMatching(/^Built 0 of 2:\n- "reading_list": not built\.[\s\S]*- "new_books": not begun: "reading_list" comes first/) as unknown });
    expect(answer(done)).toMatchObject({ text: "How do you tell books apart?", appProposal: null });
  });

  it("a part changes only itself: not another part, its name or its App, the plan, or a build of its own", async () => {
    const chat = await plannedChat();
    const tries: Reply[] = [
      create("app", READING.replace("title: title", "title: url")),
      create("pipeline", pipeline("Old books")),
      create("pipeline", { ...ALONE, title: "New books" }),
      // M74-T2d: its App by its acronym, never by its title.
      create("pipeline", pipeline("New books", { app: "Reading list" })),
      // M72-T10: it writes another part again under this one's acronym.
      create("pipeline", pipeline("New books"), "old_books"),
      edit("reading_list", [{ op: "remove", at: "types.book.title" }]),
      callTools({ name: "state_plan", input: PLAN }, { name: "build", input: { summary: "x", parts: [OLD] } }, { name: "remove_part", input: { summary: "x", part: "reading_list" } }),
    ];
    llm.answer(build(APP, NEW), create("app", READING), say("Books."), ...tries, create("pipeline", pipeline("New books")), say("The new ones."), say("Done."));
    const done = await send(chat.chatId, "Agreed.");
    const results = [4, 5, 6, 7, 8, 9, 10].flatMap((i) => toolResults(llm.requests[i]));
    expect(results.map((r) => [r.is_error, r.content])).toEqual([
      [true, 'Only the pipeline "new_books" is built here, under exactly that acronym.'],
      [true, 'Only the pipeline "new_books" is built here, under exactly that acronym.'],
      [true, 'It is in the App "reading_list": say "app": "reading_list".'],
      [true, 'It is in the App "reading_list": say "app": "reading_list".'],
      [true, 'Only the pipeline "new_books" is built here: "changes" is "new_books" or null.'],
      [true, 'Only the pipeline "new_books" is built here, under exactly that acronym.'],
      ...["state_plan", "build", "remove_part"].map((tool) => [true, expect.stringMatching(new RegExp(`^${tool} isn't for here`)) as unknown]),
    ]);
    expect(names(done)).toEqual(["New books"]);
    expect(answer(done)).toMatchObject({ plan: null, appProposal: { app: { source: READING } } });

    llm.answer(build(NEW), edit("new_books", [{ op: "set", at: "title", value: "Newer" }]), edit("new_books", [{ op: "add", at: "description", value: "Daily" }]), say("Described."), say("Done."));
    llm.requests.length = 0;
    const described = await send(chat.chatId, "Describe it.");
    expect(toolResults(llm.requests[2])[0]).toMatchObject({ is_error: true, content: "Its name and its App stay as they are." });
    expect(names(described)).toEqual(["New books"]);
    // A part that is there: as it is now, with the steps it uses whole.
    expect(told(1)).toMatch(/Keep its acronym "new_books" and say "app": "reading_list"\. It is there: change it with edit_part \("part": "new_books"\), only what is needed; write it whole with create_part \("changes": "new_books"\) when most of it changes\.[\s\S]*<part>\ntitle: New books\n[\s\S]*<\/part>[\s\S]*<steps_used>\n## http\.fetch\n[\s\S]*## data\.save\n/);
  });

  it("at a limit between parts: those built are kept, what is left is said, and go on builds it", async () => {
    const chat = await plannedChat();
    llm.answer(build(APP, NEW, OLD), create("app", READING), say("Books."), create("pipeline", pipeline("New books")), costing(1, say("The new ones.")), say("Never asked."));
    const stopped = await send(chat.chatId, "Agreed.");
    expect(llm.requests).toHaveLength(5);
    expect(answer(stopped)).toMatchObject({
      text: `This message has reached its $1.00 limit. What I've built so far is kept. Not finished: "old_books". Should I go on? Say go on, and I'll continue from here.`,
      costUsd: 1.04,
      appProposal: { summary: "The reading list", check: { errors: [] } },
    });
    expect(names(stopped)).toEqual(["New books"]);

    llm.requests.length = 0;
    llm.answer(build(OLD), create("pipeline", pipeline("Old books")), say("The old ones."), say("That's all."));
    const done = await send(chat.chatId, "go on");
    expect(JSON.stringify(llm.requests[0].messages)).toContain('\\"old_books\\": not built. This message has reached its $1.00 limit.');
    expect(names(done)).toEqual(["New books", "Old books"]);
  });

  it("stopped in the middle of a part: its change is kept, and it counts as not finished", async () => {
    const chat = await plannedChat();
    llm.answer(build(APP, NEW), costing(1, create("app", READING)));
    const stopped = await send(chat.chatId, "Agreed.");
    expect(answer(stopped)).toMatchObject({ text: expect.stringContaining('Not finished: "reading_list", "new_books".') as unknown, appProposal: { app: { name: "Reading list" } } });

    const other = await plannedChat();
    llm.answer(build(APP), create("app", READING), cutOff, say("It may not be all there."));
    const cut = await send(other.chatId, "Agreed.");
    expect(built().content).toContain('- "reading_list": begun, not finished. The answer was cut off at the output limit.');
    expect(answer(cut)).toMatchObject({ text: "It may not be all there.", error: null });
  });

  it("the model can't be reached for a part: the ones after it aren't begun, those before it are kept", async () => {
    const chat = await plannedChat();
    llm.answer(build(APP, NEW, OLD), create("app", READING), say("Books."), unreachable, say("Only the App."));
    const done = await send(chat.chatId, "Agreed.");
    expect(built().content).toMatch(/- "new_books": not built\. The builder could not be reached: overloaded\n- "old_books": not begun: no more calls could be made/);
    expect(answer(done)).toMatchObject({ text: "Only the App.", error: null, appProposal: { app: { name: "Reading list" }, pipelines: [] } });

    // Nor for the chat after it: what was built is kept, and what is left is said.
    const other = await plannedChat();
    llm.answer(build(APP, NEW), create("app", READING), say("Books."), unreachable, unreachable);
    expect(answer(await send(other.chatId, "Agreed."))).toMatchObject({
      error: null,
      text: expect.stringMatching(/^I had to stop: .*overloaded\. What I've built so far is kept\. Not finished: "new_books"\./) as unknown,
    });
  });

  it(`a part stops after ${MAX_CALLS_PER_PART} calls, and the next one is built`, async () => {
    const chat = await plannedChat();
    const reads = Array.from({ length: MAX_CALLS_PER_PART }, () => callTools({ name: "read_part", input: { part: "reading_list" } }));
    llm.answer(build(APP, NEW, OLD), create("app", READING), say("Books."), ...reads, create("pipeline", pipeline("Old books")), say("The old ones."), say("Not the new ones."));
    const done = await send(chat.chatId, "Agreed.");
    expect(built().content).toContain(`- "new_books": not built. It needed more than ${MAX_CALLS_PER_PART} steps.\n- "old_books": built.`);
    expect(names(done)).toEqual(["Old books"]);
  });

  it("parts that would replace each other's proposal aren't begun", async () => {
    await agent.post("/api/apps").send({ source: READING.replace("Reading list", "Other list") }).expect(201);
    const other = (acronym: string) => ({ ...NEW, acronym, app: "other_list" });
    const refused: [object[], string][] = [
      [[NEW, NEW], "a part is given twice."],
      [[FEED, { ...FEED, acronym: "another" }], "a pipeline of an App of its own is built alone."],
      [[APP, FEED], "all the parts must be one App's"],
      [[APP, { ...APP, acronym: "another" }], "all the parts must be one App's"],
      [[NEW], 'there is no App "reading_list"'],
      // M74-T7b: an App by its title is none.
      [[{ ...NEW, app: "Other list" }], 'there is no App "Other list": give it as a part too, or correct its acronym.'],
      [[other("one"), other("two")], `this chat isn't about the App "other_list"`],
    ];
    const chat = await plannedChat();
    llm.answer(...refused.map(([parts]) => build(...parts)), say("None of them."));
    await send(chat.chatId, "Agreed.");
    expect(llm.requests).toHaveLength(refused.length + 1);
    refused.forEach(([, why], i) => {
      expect(toolResults(llm.requests[i + 1])[0]).toMatchObject({ is_error: true, content: expect.stringContaining(`Nothing was built: ${why}`) as unknown });
    });

    // Nor over one made earlier in the message: it stays, under its own summary.
    llm.answer(create("app", READING), build(FEED), say("The App; the feed next."));
    const kept = await send(chat.chatId, "Now the App and the feed.");
    expect(built()).toMatchObject({ is_error: true, content: expect.stringContaining("already has another proposal") as unknown });
    expect(answer(kept)).toMatchObject({ proposal: null, appProposal: { summary: "A part", app: { name: "Reading list" } } });
  });

  it("a pipeline of an App of its own, built alone; a new idea's plan comes before any build", async () => {
    const fresh = await newChat();
    llm.answer(build(FEED), say("First, the plan."));
    await send(fresh.chatId, "Follow releases.");
    expect(built()).toMatchObject({ is_error: true, content: expect.stringMatching(/^Not yet: this is a new idea/) as unknown });

    const chat = await plannedChat();
    llm.answer(build(FEED), create("pipeline", ALONE), say("It reads the feed."), say("There it is."));
    const done = await send(chat.chatId, "Just the feed.");
    expect(told(1)).toContain('the pipeline "release_feed", in an App of its own');
    expect(told(1)).toContain('Write it whole with create_part ("changes": null).');
    expect(answer(done)).toMatchObject({ appProposal: null, proposal: { summary: "The reading list", definition: { title: "Release feed" }, check: { errors: [] } } });
  });

  it("an App of the user's that the chat isn't about is shown whole to its part", async () => {
    await agent.post("/api/apps").send({ source: READING }).expect(201);
    const chat = await plannedChat();
    llm.answer(build(APP), create("app", `${READING}      year: { type: number }\n`, "reading_list"), say("With the year."), say("Done."));
    const done = await send(chat.chatId, "Add the year.");
    // M74-T2c1: as saved, with its acronym written in.
    expect(told(1)).toContain(`<part>\n${READING.replace("title: Reading list\n", "title: Reading list\nacronym: reading_list\n")}`);
    expect(told(1)).toContain('write the App whole with create_part ("changes": "reading_list"), everything that stays as it is here');
    expect(answer(done).appProposal?.app).toMatchObject({ isNew: false, changes: [expect.stringContaining("year") as unknown] });
  });
});
