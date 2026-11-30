import { createPrismaConnection, lockAppAlone, type PrismaConnection } from "@realentity/storm-db";
import { type AppCheckView, type AppDraftConflictView, type AppDraftSummaryView, type AppDraftView, type BuilderChatView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import { ConflictException } from "@nestjs/common";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type request from "supertest";
import { PrismaService } from "../src/database/prisma.service";
import { PipelinesService } from "../src/pipelines/pipelines.service";
import { holding, waiting } from "./support/holding";
import { callTools, planFor, say, ScriptedChat, statePlan } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";

const MIGRATION = join(__dirname, "../../../packages/db/prisma/migrations/20270607000000_app_drafts/migration.sql");

const BOOK = {
  key: "url",
  title: "title",
  fields: {
    url: { type: "url", required: true },
    title: { type: "text", required: true },
    author: { type: "text" },
  },
};
const READING = { name: "Reading list", icon: "book", types: { Book: BOOK } };
/** The App with one field more. */
const withField = (field: string, app = READING) => ({ ...app, types: { Book: { ...app.types.Book, fields: { ...app.types.Book.fields, [field]: { type: "text" } } } } });
const COLLECT = {
  name: "Book feed",
  app: "Reading list",
  policy: { allowedDomains: ["books.example.org"] },
  steps: [
    { id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } },
    { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "Book" } },
  ],
};
const proposeApp = (app: unknown, pipelines: unknown[], summary = "A reading list") => callTools({ name: "propose_app", input: { summary, app, pipelines } });

// M72-T2: an App's draft, stored: one per App, every change a version, Save applies it whole
describe("App drafts (M72-T2)", () => {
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
  const drafts = async () => (await agent.get("/api/app-drafts").expect(200)).body as AppDraftSummaryView[];
  const draft = async (draftId: string) => (await agent.get(`/api/app-drafts/${draftId}`).expect(200)).body as AppDraftView;
  const lastMessage = (chat: BuilderChatView) => chat.messages.at(-1)!.messageId;
  const saveApp = (chat: BuilderChatView, body: object = {}) => agent.post(`/api/builder/chats/${chat.chatId}/messages/${lastMessage(chat)}/save-app`).send(body);
  /** A new chat whose brief was agreed: it may propose. */
  const briefedChat = async () => {
    const chat = await newChat();
    llm.first(...statePlan(planFor({ name: "Reading list", types: ["Book"] }, "Book feed", "By author")));
    await send(chat.chatId, "I have an idea.");
    return chat;
  };
  /** The Reading list App with its Book feed, built in a chat and saved. */
  const savedApp = async () => {
    llm.answer(proposeApp(READING, [COLLECT]), say("Here it is."));
    const chat = await send((await briefedChat()).chatId, "Keep my books.");
    await saveApp(chat).expect(201);
    llm.reset();
    return (await db.client.app.findFirstOrThrow({ where: { userId, name: "Reading list" } })).appId;
  };

  it("saved from the chat or the Apps page, it has a save's 10 minutes: the first transaction's limit counts (M72-T7)", async () => {
    const appId = await savedApp();
    const begun = jest.spyOn(api.app.get(PrismaService), "transaction");
    const limits = () => begun.mock.calls.splice(0).map(([, limit]) => limit)[0];
    try {
      for (const field of ["year", "isbn"]) {
        llm.answer(proposeApp(withField(field, withField("year")), []), say("Added."));
        const chat = await send((await newChat({ appId })).chatId, `Add ${field}.`);
        limits();
        if (field === "year") await saveApp(chat).expect(201);
        else await agent.post(`/api/app-drafts/${(await drafts())[0].draftId}/save`).send({}).expect(201);
        expect(limits()).toBe(600_000);
      }
    } finally {
      begun.mockRestore();
    }
  });

  it("a proposal is its App's draft; a change in the chat is the draft's next version, with the pipelines kept", async () => {
    llm.answer(proposeApp(READING, [COLLECT]), say("Here it is."));
    const chat = await briefedChat();
    const first = await send(chat.chatId, "Keep my books.");
    expect(await drafts()).toEqual([
      expect.objectContaining({ name: "Reading list", appId: null, status: "open", version: 1, pipelines: ["Book feed"], chatIds: [chat.chatId] }),
    ]);

    llm.answer(proposeApp(withField("year"), []), say("Added the year."));
    await send(chat.chatId, "Add the year.");
    const [summary] = await drafts();
    expect(summary).toMatchObject({ version: 2, pipelines: ["Book feed"] });
    const detail = await draft(summary.draftId);
    expect(detail.source).toContain("year");
    expect(detail.pipelineSources).toEqual([expect.objectContaining({ name: "Book feed", isNew: true })]);
    // Every version kept, each with the message that made it.
    const versions = await db.client.appDraftVersion.findMany({ where: { appDraftId: summary.draftId }, orderBy: { version: "asc" } });
    expect(versions.map((v) => [v.version, v.builderChatId, v.builderMessageId !== null])).toEqual([
      [1, chat.chatId, true],
      [2, chat.chatId, true],
    ]);
    expect(versions[0].builderMessageId).toBe(lastMessage(first));
  });

  it("Save applies the draft: the App and its pipeline saved, the draft kept as saved; a change after is a new draft of the App", async () => {
    const appId = await savedApp();
    expect(await drafts()).toEqual([]);
    const saved = await db.client.appDraft.findFirstOrThrow({ where: { userId } });
    expect(saved).toMatchObject({ status: "saved", appId });
    expect(await db.client.pipeline.count({ where: { userId, name: "Book feed", currentVersionId: { not: null } } })).toBe(1);

    // A chat about the saved App: its draft starts from the App's version and the pipeline's.
    const app = await db.client.app.findUniqueOrThrow({ where: { appId } });
    const feed = await db.client.pipeline.findFirstOrThrow({ where: { userId, name: "Book feed" } });
    llm.answer(proposeApp(withField("year"), [{ ...COLLECT, description: "New books from the feed" }], "The year"), say("Added."));
    await send((await newChat({ appId })).chatId, "Add the year, and describe the feed.");
    const [open] = await drafts();
    expect(open).toMatchObject({ appId, version: 1, pipelines: ["Book feed"] });
    expect(open.draftId).not.toBe(saved.appDraftId);
    const row = await db.client.appDraft.findUniqueOrThrow({ where: { appDraftId: open.draftId } });
    expect(row.baseVersionId).toBe(app.currentVersionId);
    const version = await db.client.appDraftVersion.findFirstOrThrow({ where: { appDraftId: open.draftId } });
    expect((version.pipelines as { baseVersionId: string }[])[0].baseVersionId).toBe(feed.currentVersionId);
  });

  it("one draft per App: a second chat about it goes on with the same draft; an older proposal can't be saved over it", async () => {
    const appId = await savedApp();
    const first = await newChat({ appId });
    llm.answer(proposeApp(withField("year"), [], "The year"), say("Added the year."));
    const year = await send(first.chatId, "Add the year.");
    const second = await newChat({ appId });
    llm.answer(proposeApp(withField("pages", withField("year")), [], "The pages"), say("Added the pages."));
    const pages = await send(second.chatId, "Add the number of pages.");
    // The second chat's builder was given the draft as the first left it.
    expect(JSON.stringify(llm.requests.at(-1)!.messages)).toContain("Changed since the draft's last version");

    const [open] = await drafts();
    expect(open).toMatchObject({ appId, version: 2, chatIds: [second.chatId, first.chatId] });
    expect((await draft(open.draftId)).source).toMatch(/year[\s\S]*pages/);

    const older = await saveApp(year).expect(409);
    expect((older.body as { message: string }).message).toContain("changed since this proposal (in another chat, or in the designer)");
    await saveApp(pages).expect(201);
    const fields = (await agent.get(`/api/apps/${appId}`).expect(200)).body as { source: string };
    expect(fields.source).toMatch(/year[\s\S]*pages/);
  });

  it("an App changed since its draft began: Save says what changed there, and saves over it only when asked", async () => {
    const appId = await savedApp();
    const chat = await newChat({ appId });
    llm.answer(proposeApp(withField("year"), [], "The year"), say("Added the year."));
    const proposed = await send(chat.chatId, "Add the year.");
    // Meanwhile, in the designer.
    await agent.put(`/api/apps/${appId}`).send({ source: JSON.stringify(withField("isbn")) }).expect(200);

    const refused = await saveApp(proposed).expect(409);
    const conflict = refused.body as AppDraftConflictView;
    expect(conflict.message).toContain('"Reading list" changed since this draft began');
    expect(conflict.changedSince).toEqual([expect.stringMatching(/^the App: .*isbn/)]);
    expect(await drafts()).toHaveLength(1);

    // M72-T6: the field added meanwhile goes: a question of its own.
    expect(((await saveApp(proposed, { overChanges: true }).expect(409)).body as AppDraftConflictView).losses).toEqual(["Book.isbn removed"]);
    await saveApp(proposed, { overChanges: true, losses: ["Book.isbn removed"] }).expect(201);
    const saved = (await agent.get(`/api/apps/${appId}`).expect(200)).body as { source: string };
    expect(saved.source).toContain("year");
    expect(saved.source).not.toContain("isbn");
  });

  it("a change made by hand is the draft's next version, its pipelines kept; the chat goes on from it, its older proposal not saved over it", async () => {
    llm.answer(proposeApp(READING, [COLLECT]), say("Here it is."));
    const chat = await briefedChat();
    const proposedOne = await send(chat.chatId, "Keep my books.");
    const [open] = await drafts();

    // Refused: an App that doesn't hold, and one under another name (a new App's draft is found by its name).
    const broken = await agent.post(`/api/app-drafts/${open.draftId}/versions`).send({ source: "name: Reading list\ntypes: {}\n" }).expect(400);
    expect((broken.body as { message: string }).message).toBe("The App doesn't hold together");
    const renamed = await agent.post(`/api/app-drafts/${open.draftId}/versions`).send({ source: JSON.stringify({ ...READING, name: "Books" }) }).expect(400);
    expect((renamed.body as { message: string }).message).toContain(`A draft keeps its App's name ("Reading list")`);

    const byHand = (await agent.post(`/api/app-drafts/${open.draftId}/versions`).send({ source: JSON.stringify(withField("isbn")) }).expect(201)).body as AppDraftView;
    expect(byHand).toMatchObject({ version: 2, pipelines: ["Book feed"], summary: "Changed in the designer" });
    expect(byHand.source).toContain("isbn");
    const row = await db.client.appDraftVersion.findFirstOrThrow({ where: { appDraftId: open.draftId, version: 2 } });
    expect([row.builderChatId, row.builderMessageId]).toEqual([null, null]);

    // The chat's proposal from before it can't be saved over it; the chat's next proposal builds on it.
    const older = await saveApp(proposedOne).expect(409);
    expect((older.body as { message: string }).message).toContain("changed since this proposal (in another chat, or in the designer)");
    llm.answer(proposeApp(withField("year", withField("isbn")), [], "The year"), say("Added the year."));
    const next = await send(chat.chatId, "Add the year.");
    expect(JSON.stringify(llm.requests.at(-1)!.messages)).toMatch(/Changed since the draft's last version:\\n[^"]*year/);
    expect((await drafts())[0]).toMatchObject({ version: 3, pipelines: ["Book feed"] });
    await saveApp(next).expect(201);
  });

  it("discarded: no longer open, kept, the App as it was; deleting an App discards its draft", async () => {
    const appId = await savedApp();
    const chat = await newChat({ appId });
    llm.answer(proposeApp(withField("year"), [], "The year"), say("Added the year."));
    const proposed = await send(chat.chatId, "Add the year.");
    const [open] = await drafts();
    await agent.post(`/api/app-drafts/${open.draftId}/discard`).expect(204);
    expect(await drafts()).toEqual([]);
    expect(await db.client.appDraft.findUniqueOrThrow({ where: { appDraftId: open.draftId } })).toMatchObject({ status: "discarded" });
    expect(await db.client.appDraftVersion.count({ where: { appDraftId: open.draftId } })).toBe(1);
    await saveApp(proposed).expect(409);
    await agent.post(`/api/app-drafts/${open.draftId}/discard`).expect(409);
    expect(((await agent.get(`/api/apps/${appId}`).expect(200)).body as { source: string }).source).not.toContain("year");

    // A new draft of it, then the App deleted (its pipeline first): the draft is discarded with it, not left open.
    llm.answer(proposeApp(withField("pages"), [], "The pages"), say("Added."));
    await send(chat.chatId, "Add the pages.");
    expect(await drafts()).toHaveLength(1);
    const feed = await db.client.pipeline.findFirstOrThrow({ where: { userId, name: "Book feed" } });
    await agent.delete(`/api/pipelines/${feed.pipelineId}`).expect(204);
    await agent.delete(`/api/apps/${appId}`).expect(204);
    expect(await drafts()).toEqual([]);
    expect(await db.client.appDraft.count({ where: { userId, status: "discarded" } })).toBe(2);
  });

  it("a field renamed with the pipeline that uses it: saved together, though the saved pipeline alone would break", async () => {
    const list = { name: "By author", app: "Reading list", steps: [{ id: "books", type: "data.read", with: { type: "Book", sort: "author" } }] };
    llm.answer(proposeApp(READING, [list]), say("Here it is."));
    await saveApp(await send((await briefedChat()).chatId, "List my books.")).expect(201);
    const { appId } = await db.client.app.findFirstOrThrow({ where: { userId, name: "Reading list" } });

    const { author, ...fields } = BOOK.fields;
    const renamed = { ...READING, types: { Book: { ...BOOK, fields: { ...fields, writer: author } } } };
    llm.reset();
    llm.answer(proposeApp(renamed, [{ ...list, steps: [{ ...list.steps[0], with: { type: "Book", sort: "writer" } }] }]), say("Renamed."));
    const changed = await send((await newChat({ appId })).chatId, "Call the author the writer.");
    expect(changed.messages.at(-1)!.appProposal).not.toBeNull();
    // M72-T6: a rename is a field removed and another added: what it held isn't moved.
    expect(((await saveApp(changed).expect(409)).body as AppDraftConflictView).losses).toEqual(["Book.author removed"]);
    const saved = await saveApp(changed, { losses: ["Book.author removed"] });
    expect({ status: saved.status, message: (saved.body as { message?: string }).message }).toEqual({ status: 201, message: undefined });
    expect(((await agent.get(`/api/apps/${appId}`).expect(200)).body as { source: string }).source).toContain("writer");
  });

  it("Save all or nothing: when one of its pipelines can't be saved, neither is the App, and the draft stays open", async () => {
    const appId = await savedApp();
    const before = (await db.client.app.findUniqueOrThrow({ where: { appId } })).currentVersionId;
    llm.answer(proposeApp(withField("year"), [{ ...COLLECT, description: "New books" }]), say("Added."));
    const changed = await send((await newChat({ appId })).chatId, "Add the year.");
    const failing = jest.spyOn(api.app.get(PipelinesService), "addVersion").mockRejectedValueOnce(new ConflictException("Taken meanwhile"));
    try {
      await saveApp(changed).expect(409);
    } finally {
      failing.mockRestore();
    }
    expect((await db.client.app.findUniqueOrThrow({ where: { appId } })).currentVersionId).toBe(before);
    expect(await drafts()).toHaveLength(1);
    // The proposal is still open too: saved again, both are.
    const chat = (await agent.get(`/api/builder/chats/${changed.chatId}`).expect(200)).body as BuilderChatView;
    expect(chat.messages.at(-1)!.appProposal).toMatchObject({ status: "open", savedAppId: null });
    await saveApp(changed).expect(201);
    expect((await db.client.app.findUniqueOrThrow({ where: { appId } })).currentVersionId).not.toBe(before);
    expect(await drafts()).toEqual([]);
  });

  // M72-T6: the comparison didn't see these: the App's change was skipped, and the draft was saved without it.
  it("a change of a type's moves alone is saved, and one of its mine alone is checked: refused when a pipeline writes it", async () => {
    const staged = (moves: object[]) => ({ ...READING, types: { Book: { ...BOOK, stages: { field: "status", initial: "new", states: ["new", "read"], moves } } } });
    const moves = [{ from: "new", to: ["read"] }];
    llm.answer(proposeApp(staged(moves), [COLLECT]), say("Here it is."));
    await saveApp(await send((await briefedChat()).chatId, "Keep my books.")).expect(201);
    const { appId } = await db.client.app.findFirstOrThrow({ where: { userId, name: "Reading list" } });

    llm.reset();
    const back = staged([...moves, { from: "read", to: ["new"] }]);
    llm.answer(proposeApp(back, []), say("It can go back."));
    const changed = await send((await newChat({ appId })).chatId, "Let me move a book back.");
    await saveApp(changed).expect(201);
    const version = await db.client.appVersion.findFirstOrThrow({ where: { appId }, orderBy: { version: "desc" } });
    expect(version).toMatchObject({ version: 2, changeSummary: "Book moves between stages changed" });
    expect(changed.messages.at(-1)!.appProposal!.app.changes).toEqual(["Book moves between stages changed"]);

    // Its feed, deleted while the change is made and saved again after, writes what is now mine.
    llm.reset();
    const feed = await db.client.pipeline.findFirstOrThrow({ where: { userId, name: "Book feed" } });
    await agent.delete(`/api/pipelines/${feed.pipelineId}`).expect(204);
    llm.answer(proposeApp({ ...back, types: { Book: { ...back.types.Book, mine: true } } }, []), say("Only you add books."));
    const mine = await send((await newChat({ appId })).chatId, "Only I add books.");
    expect(mine.messages.at(-1)!.appProposal!.app.changes).toEqual(["Book mine: false → true"]);
    await agent.post("/api/pipelines").send({ source: JSON.stringify(COLLECT) }).expect(201);
    expect(((await saveApp(mine).expect(409)).body as { message: string }).message).toContain('It would break "Book feed"');
    expect(await db.client.appVersion.count({ where: { appId } })).toBe(2);
    expect(await drafts()).toHaveLength(1);
  });

  // M72-T6
  describe("a change that removes something, or that the saved data loses by", () => {
    const { author: _author, ...fields } = BOOK.fields;
    const noAuthor = { ...READING, types: { Book: { ...BOOK, fields } } };
    const book = (appId: string, key: string) =>
      db.client.dataEntity.create({ data: { appId, type: "Book", key, value: { url: key, title: "T", author: "A" } } });
    const line = (items: string) => `Book.author removed: values of ${items} deleted permanently`;
    const asked = async (response: request.Test) => ((await response.expect(409)).body as AppDraftConflictView).losses;

    it("Save says what, with how many items, and saves only with a yes to each line; a yes to the rest isn't one", async () => {
      const appId = await savedApp();
      await book(appId, "https://books.example.org/1");
      llm.answer(proposeApp(noAuthor, []), say("Removed."));
      const changed = await send((await newChat({ appId })).chatId, "Remove the author.");
      // Said on its card too, as the check found it.
      expect(changed.messages.at(-1)!.appProposal!.check).toEqual({ errors: [], warnings: [line("1 item")] });

      expect(await asked(saveApp(changed))).toEqual([line("1 item")]);
      expect(await asked(saveApp(changed, { overChanges: true, breakUses: true }))).toEqual([line("1 item")]);
      expect(await db.client.appVersion.count({ where: { appId } })).toBe(1);
      expect(await drafts()).toHaveLength(1);

      // One more since the yes: asked again, with the count now.
      await book(appId, "https://books.example.org/2");
      expect(await asked(saveApp(changed, { losses: [line("1 item")] }))).toEqual([line("2 items")]);
      await saveApp(changed, { losses: [line("2 items")] }).expect(201);
      expect(await db.client.appVersion.count({ where: { appId } })).toBe(2);
      const saved = await db.client.dataEntity.findMany({ where: { appId } });
      expect(saved.map((e) => Object.keys(e.value as object).sort())).toEqual([["title", "url"], ["title", "url"]]);
    });

    // M72-T7
    it("a renamed field: its check says Save asks; asked what happens to its values first, then for a yes to the result", async () => {
      const appId = await savedApp();
      await book(appId, "https://books.example.org/1");
      llm.answer(proposeApp(withField("writer", noAuthor as typeof READING), []), say("Renamed."));
      const changed = await send((await newChat({ appId })).chatId, "Call the author writer.");
      expect(changed.messages.at(-1)!.appProposal!.check?.warnings).toEqual([
        "Book.author removed: 1 item has a value; Save asks whether to move these values to Book.writer, or delete them",
      ]);
      const first = (await saveApp(changed).expect(409)).body as AppDraftConflictView;
      expect([first.choices.map((c) => c.id), first.losses]).toEqual([["Book.author"], []]);
      const choices = { "Book.author": "writer" };
      const then = (await saveApp(changed, { choices }).expect(409)).body as AppDraftConflictView;
      expect([then.choices, then.losses, then.deletes]).toEqual([[], ["Book.author → Book.writer: values of 1 item moved"], false]);
      expect(await drafts()).toHaveLength(1);
      await saveApp(changed, { choices, losses: then.losses }).expect(201);
      const [saved] = await db.client.dataEntity.findMany({ where: { appId } });
      expect(saved.value).toEqual({ url: "https://books.example.org/1", title: "T", writer: "A" });
    });

    it("a removal added to the draft after the yes is asked about; what only adds is not", async () => {
      const appId = await savedApp();
      llm.answer(proposeApp(noAuthor, []), say("Removed."));
      const chat = await newChat({ appId });
      const first = await send(chat.chatId, "Remove the author.");
      expect(await asked(saveApp(first))).toEqual(["Book.author removed"]);
      llm.answer(proposeApp({ ...noAuthor, types: { Book: { key: "url", fields: { url: BOOK.fields.url, year: { type: "text" } } } } }, []), say("And the title."));
      const second = await send(chat.chatId, "Remove the title too, and add the year.");
      expect(await asked(saveApp(second, { losses: ["Book.author removed"] }))).toEqual(["Book.title removed", "Book.author removed"]);
      await saveApp(second, { losses: ["Book.author removed", "Book.title removed"] }).expect(201);
    });

    it("asked after what changed meanwhile, on its own; the designer's check says the same", async () => {
      const appId = await savedApp();
      await book(appId, "https://books.example.org/1");
      llm.answer(proposeApp(noAuthor, []), say("Removed."));
      const changed = await send((await newChat({ appId })).chatId, "Remove the author.");
      await agent.put(`/api/apps/${appId}`).send({ source: JSON.stringify(withField("isbn")) }).expect(200);
      const first = (await saveApp(changed).expect(409)).body as AppDraftConflictView;
      expect([first.changedSince.length, first.losses]).toEqual([1, []]);
      const then = (await saveApp(changed, { overChanges: true }).expect(409)).body as AppDraftConflictView;
      expect(then).toMatchObject({ message: 'Saving "Reading list" changes saved data', changedSince: [], usedBy: [] });
      // The field added meanwhile goes too: nothing has a value for it.
      expect([...then.losses].sort()).toEqual([line("1 item"), "Book.isbn removed"]);
      const checked = (await agent.post("/api/apps/check").send({ appId, source: JSON.stringify(noAuthor) }).expect(201)).body as AppCheckView;
      expect(checked.losses).toEqual(then.losses);
      await saveApp(changed, { overChanges: true, losses: then.losses }).expect(201);
    });

    it("another App's items of a type of the same name don't count", async () => {
      const appId = await savedApp();
      const other = (await agent.post("/api/apps").send({ source: JSON.stringify({ ...READING, name: "Other list" }) }).expect(201)).body as { appId: string };
      await book(other.appId, "https://books.example.org/1");
      const checked = (await agent.post("/api/apps/check").send({ appId, source: JSON.stringify(noAuthor) }).expect(201)).body as AppCheckView;
      expect(checked.losses).toEqual(["Book.author removed"]);
    });
  });

  it("Save pressed twice at once: saved once, the other refused", async () => {
    const appId = await savedApp();
    llm.answer(proposeApp(withField("year"), [{ ...COLLECT, description: "New books" }]), say("Added."));
    const changed = await send((await newChat({ appId })).chatId, "Add the year.");
    const both = await Promise.all([saveApp(changed), saveApp(changed)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await db.client.appVersion.count({ where: { appId } })).toBe(2);
    expect(await db.client.pipelineVersion.count()).toBe(2);
  });

  // M72-T7
  it("Save waits for another save of the App, and asks about what it changed", async () => {
    const appId = await savedApp();
    llm.answer(proposeApp(withField("year"), []), say("Added."));
    const changed = await send((await newChat({ appId })).chatId, "Add the year.");
    const other = await holding(db.client, async (tx) => {
      await lockAppAlone(tx, appId, 5_000);
      const source = JSON.stringify(withField("isbn"));
      const version = await tx.appVersion.create({ data: { appId, version: 2, definition: {}, source } });
      await tx.app.update({ where: { appId }, data: { currentVersionId: version.appVersionId } });
    });
    const saving = saveApp(changed).then((response) => response);
    await waiting(db.client);
    await other.letGo();
    const asked = await saving;
    expect(asked.status).toBe(409);
    expect((asked.body as AppDraftConflictView).changedSince).toEqual([expect.stringMatching(/^the App: .*isbn/)]);
    expect(await db.client.appVersion.count({ where: { appId } })).toBe(2);
    expect((await drafts()).map((d) => d.status)).toEqual(["open"]);
  });

  it("never replaces another App's pipeline of the same name: refused, nothing saved", async () => {
    await agent.post("/api/apps").send({ source: JSON.stringify({ ...READING, name: "Other list" }) }).expect(201);
    await agent.post("/api/pipelines").send({ source: JSON.stringify({ ...COLLECT, app: "Other list" }) }).expect(201);
    llm.answer(proposeApp(READING, [COLLECT]), say("Here it is."));
    const proposed = await send((await briefedChat()).chatId, "Keep my books.");
    const refused = await saveApp(proposed);
    expect({ status: refused.status, message: (refused.body as { message?: string }).message }).toEqual({
      status: 409,
      message: expect.stringContaining('"Book feed" is another pipeline, in "Other list"') as unknown,
    });
    expect(await db.client.app.count()).toBe(1);
    expect(await db.client.pipelineVersion.count()).toBe(1);
    expect(await drafts()).toHaveLength(1);
  });

  it("a pipeline of the App outside the draft that it would break: refused, nothing saved", async () => {
    const appId = await savedApp();
    const { author, ...fields } = BOOK.fields;
    llm.answer(proposeApp({ ...READING, types: { Book: { ...BOOK, fields: { ...fields, writer: author } } } }, [{ ...COLLECT, description: "New books" }]), say("Renamed."));
    const changed = await send((await newChat({ appId })).chatId, "Call the author the writer.");
    // Saved by hand since, and it uses the field.
    const list = { name: "By author", app: "Reading list", steps: [{ id: "books", type: "data.read", with: { type: "Book", sort: "author" } }] };
    await agent.post("/api/pipelines").send({ source: JSON.stringify(list) }).expect(201);
    const refused = await saveApp(changed).expect(409);
    expect((refused.body as { message: string }).message).toContain('It would break "By author"');
    expect(await db.client.appVersion.count({ where: { appId } })).toBe(1);
    expect(await db.client.pipelineVersion.count()).toBe(2);
    expect(await drafts()).toHaveLength(1);
  });

  describe("an App renamed while its draft is open", () => {
    const rename = (appId: string, app: object = READING) =>
      agent.put(`/api/apps/${appId}`).send({ source: JSON.stringify({ ...app, name: "My books" }) }).expect(200);
    const apps = async () => (await db.client.app.findMany({ where: { userId } })).map((a) => [a.appId, a.name]);
    const outcome = (response: { status: number; body: unknown }) => ({ status: response.status, message: (response.body as { message?: string }).message });

    it("saved from its chat: the same App under its new name, without asking, its other changes saved", async () => {
      const appId = await savedApp();
      llm.answer(proposeApp(withField("year"), [], "The year"), say("Added."));
      const changed = await send((await newChat({ appId })).chatId, "Add the year.");
      await rename(appId);
      const [open] = await drafts();
      expect(open).toMatchObject({ appId, name: "My books" });
      expect((await draft(open.draftId)).source).toContain("My books");

      expect(outcome(await saveApp(changed))).toEqual({ status: 201, message: undefined });
      expect(await apps()).toEqual([[appId, "My books"]]);
      expect(((await agent.get(`/api/apps/${appId}`).expect(200)).body as { source: string }).source).toContain("year");
    });

    it("saved from the Apps page with a pipeline changed: still that App's pipeline; one the draft didn't change gets no version", async () => {
      const appId = await savedApp();
      const other = { ...COLLECT, name: "Book feed 2" };
      await agent.post("/api/pipelines").send({ source: JSON.stringify(other) }).expect(201);
      llm.answer(proposeApp(withField("year"), [{ ...COLLECT, description: "New books" }, other]), say("Added."));
      await send((await newChat({ appId })).chatId, "Add the year.");
      await rename(appId);
      const [open] = await drafts();

      expect(outcome(await agent.post(`/api/app-drafts/${open.draftId}/save`).send({}))).toEqual({ status: 201, message: undefined });
      expect(await apps()).toEqual([[appId, "My books"]]);
      const versions = await db.client.pipelineVersion.findMany({ include: { pipeline: true }, orderBy: { version: "asc" } });
      expect(versions.map((v) => [v.pipeline.name, v.version]).sort()).toEqual([["Book feed 2", 1], ["Book feed", 1], ["Book feed", 2]]);
      const latest = versions.find((v) => v.pipeline.name === "Book feed" && v.version === 2)!;
      expect(latest.definition).toMatchObject({ app: "My books", refs: { appId } });
    });

    it("changed besides its name: Save asks about that only, and saving over it keeps the new name", async () => {
      const appId = await savedApp();
      llm.answer(proposeApp(withField("year"), [], "The year"), say("Added."));
      const changed = await send((await newChat({ appId })).chatId, "Add the year.");
      await rename(appId, withField("isbn"));
      const refused = await saveApp(changed).expect(409);
      expect((refused.body as AppDraftConflictView).changedSince).toEqual([expect.stringMatching(/^the App: .*isbn/)]);
      await saveApp(changed, { overChanges: true, losses: ["Book.isbn removed"] }).expect(201);
      expect(await apps()).toEqual([[appId, "My books"]]);
    });

    it("an older proposal, from another chat, is refused and makes no App; the designer keeps the new name", async () => {
      const appId = await savedApp();
      llm.answer(proposeApp(withField("year"), [], "The year"), say("Added."));
      const older = await send((await newChat({ appId })).chatId, "Add the year.");
      llm.answer(proposeApp(withField("pages", withField("year")), [], "The pages"), say("Added."));
      await send((await newChat({ appId })).chatId, "Add the pages.");
      await rename(appId);
      await saveApp(older).expect(409);
      expect(await apps()).toEqual([[appId, "My books"]]);
      expect(await drafts()).toHaveLength(1);

      const [open] = await drafts();
      const versions = `/api/app-drafts/${open.draftId}/versions`;
      await agent.post(versions).send({ source: JSON.stringify(withField("isbn")) }).expect(400);
      await agent.post(versions).send({ source: JSON.stringify({ ...withField("isbn"), name: "My books" }) }).expect(201);
    });
  });

  it("the migration: each App's latest open proposal is its draft, its pipelines with the versions they change", async () => {
    const appId = await savedApp();
    const feed = await db.client.pipeline.findFirstOrThrow({ where: { userId, name: "Book feed" } });
    const app = await db.client.app.findUniqueOrThrow({ where: { appId } });
    // Two chats about the App, the second proposing later; and a new App's proposal in a third.
    const older = await newChat({ appId });
    llm.answer(proposeApp(withField("year"), [], "The year"), say("Added."));
    await send(older.chatId, "Add the year.");
    const later = await newChat({ appId });
    llm.answer(proposeApp(withField("pages"), [{ ...COLLECT, description: "New books" }], "The pages"), say("Added."));
    await send(later.chatId, "Add the pages.");
    llm.answer(proposeApp({ ...READING, name: "Films", types: { Film: BOOK } }, [], "Films"), say("Here."));
    const films = await send((await briefedChat()).chatId, "And my films.");

    // As it was before drafts: the proposals on the messages only.
    await db.client.builderChat.updateMany({ data: { appDraftId: null } });
    await db.client.appDraft.deleteMany();
    await db.client.$executeRawUnsafe(`DROP INDEX "AppDrafts_appId_open_key"`);
    await db.client.$executeRawUnsafe(`DROP INDEX "AppDrafts_userId_name_new_open_key"`);
    const sql = readFileSync(MIGRATION, "utf8").replace(/^--.*$/gm, "");
    const from = sql.indexOf('CREATE UNIQUE INDEX "AppDrafts_appId_open_key"');
    for (const statement of sql.slice(from).split(/;\s*\n/).filter((s) => s.trim())) await db.client.$executeRawUnsafe(statement);

    const rows = await db.client.appDraft.findMany({ where: { userId }, include: { versions: true, chats: true }, orderBy: { name: "asc" } });
    expect(rows.map((d) => [d.name, d.appId, d.baseVersionId, d.status, d.versions.length])).toEqual([
      ["Films", null, null, "open", 1],
      ["Reading list", appId, app.currentVersionId, "open", 1],
    ]);
    const reading = rows[1];
    expect(reading.versions[0].source).toContain("pages");
    expect(reading.versions[0].builderChatId).toBe(later.chatId);
    expect((reading.versions[0].pipelines as { definition: { name: string }; baseVersionId: string }[]).map((p) => [p.definition.name, p.baseVersionId])).toEqual([
      ["Book feed", feed.currentVersionId],
    ]);
    expect(reading.chats.map((c) => c.builderChatId)).toEqual([later.chatId]);
    expect(rows[0].versions[0].builderMessageId).toBe(lastMessage(films));
    expect(rows[0].versions[0].pipelines).toEqual([]);
    // The indexes hold from now on: a second open draft of the App is refused.
    await expect(db.client.appDraft.create({ data: { userId, appId, name: "Reading list" } })).rejects.toThrow();
  });
});
