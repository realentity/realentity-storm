import { createPrismaConnection, lockAppAlone, type PrismaConnection } from "@realentity/storm-db";
import {
  acronymFromTitle,
  type AppDetailView,
  type AppDraftConflictView,
  type AppDraftView,
  type BuilderChatView,
  type PipelineDetailView,
  type RestoreListView,
  type RestorePreviewView,
} from "@realentity/storm-shared";
import { type ChatResponse } from "@realentity/storm-llm";
import type request from "supertest";
import { holding, waiting } from "./support/holding";
import { say, ScriptedChat } from "./support/scripted-chat";
import { createTestApp, type TestApp } from "./support/test-app";
import { readItem, saveRow, updateItem } from "./support/type-ids";
import { inApp } from "./support/in-app";

const YEAR = "      year: { type: number }\n";
const AUTHOR = "      author: { type: text }\n";
const appSource = (name: string, fields = "", run = "") => `title: ${name}
types:
  book:
    key: title
    fields:
      title: { type: text, required: true }
${fields}${run ? `pages:\n  - list: book\n    actions:\n      - { label: Start, run: ${run} }\n` : ""}`;
const pipelineSource = (name: string, app: string | null, text = "First", more = "") => `title: ${name}
${app ? `app: ${acronymFromTitle(app)}\n` : ""}${more}steps:
  - id: tell
    type: notify.telegram
    with: { text: "${text}" }
`;

// M72-T7: an App and its pipelines restored to an earlier save, as a draft
describe("Restore", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let appId: string;
  const llm = new ScriptedChat();

  beforeAll(async () => {
    api = await createTestApp({ builderLlm: llm });
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    appId = await newApp(appSource("Books"));
  });

  afterEach(async () => {
    llm.reset();
    await db.client.builderChat.deleteMany();
    await db.client.appDraft.deleteMany();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  /** Sent now: supertest sends a request only once it is waited for. */
  const sent = (call: request.Test): Promise<request.Response> => call.then((response) => response);
  const newApp = async (source: string) => ((await agent.post("/api/apps").send({ source }).expect(201)).body as AppDetailView).appId;
  const saveApp = (source: string, body: object = {}) => agent.put(`/api/apps/${appId}`).send({ source, ...body }).expect(200);
  const newPipeline = async (source: string) => ((await agent.post("/api/pipelines").send(inApp(source)).expect(201)).body as PipelineDetailView).pipelineId;
  /** `app`: its App as chosen, by id (M72-T10: moved only when the user says so). */
  const addVersion = (pipelineId: string, source: string, app?: string | null) =>
    agent.post(`/api/pipelines/${pipelineId}/versions`).send({ source, ...(app !== undefined ? { bindings: { app } } : {}) }).expect(201);
  const pipeline = async (pipelineId: string) => (await agent.get(`/api/pipelines/${pipelineId}`).expect(200)).body as PipelineDetailView;
  const textOf = async (pipelineId: string) => (await pipeline(pipelineId)).current!.definition.steps[0].with.text;
  const list = async (query = "") => (await agent.get(`/api/apps/${appId}/restore${query}`).expect(200)).body as RestoreListView;
  /** The save point with this number. */
  const point = async (number: number) => ({ savePointId: (await db.client.appSavePoint.findFirstOrThrow({ where: { appId, number } })).appSavePointId });
  const preview = async (body: object) => (await agent.post(`/api/apps/${appId}/restore/preview`).send(body).expect(200)).body as RestorePreviewView;
  const restore = async (body: object) => {
    const { draftId } = (await agent.post(`/api/apps/${appId}/restore`).send(body).expect(201)).body as { draftId: string };
    return (await agent.get(`/api/app-drafts/${draftId}`).expect(200)).body as AppDraftView;
  };
  const saveAll = (draftId: string, body: object = {}) => agent.post(`/api/app-drafts/${draftId}/save`).send(body);
  const asBefore = () => db.client.appSavePoint.deleteMany();

  it("restores the App and its pipelines as they were together, as a draft; nothing is saved until Save all", async () => {
    const feed = await newPipeline(pipelineSource("Feed", "Books"));
    const same = await newPipeline(pipelineSource("Same", "Books"));
    await addVersion(feed, pipelineSource("Feed", "Books", "Second"));
    await saveApp(appSource("Books", YEAR));
    await agent.patch(`/api/pipelines/${feed}`).send({ essential: true }).expect(200);
    const before = await db.client.appSavePoint.count();

    const shown = await preview(await point(3));
    expect(shown).toMatchObject({ version: 1, app: ["book.year removed"], deleted: [], moved: [], newer: [], others: [], openDraftId: null });
    expect(shown.pipelines).toEqual([{ name: "Feed", changes: [expect.any(String)] }]);
    expect(await db.client.appDraft.count()).toBe(0);

    const draft = await restore(await point(3));
    expect(draft).toMatchObject({ name: "Books", appId, status: "open", version: 1, pipelines: ["Feed"], chatIds: [] });
    expect(draft.pipelineSources).toEqual([expect.objectContaining({ name: "Feed", isNew: false })]);
    expect(draft.restored).toBe("Restored from a save with version 1 of the App. Data deleted since doesn't come back.");
    expect([(await pipeline(feed)).currentVersion, await db.client.appVersion.count(), await db.client.appSavePoint.count()]).toEqual([2, 2, before]);

    await saveAll(draft.draftId).expect(201);
    const app = (await agent.get(`/api/apps/${appId}`).expect(200)).body as AppDetailView;
    expect([app.version, Object.keys(app.definition.types.book.fields)]).toEqual([3, ["title"]]);
    expect([(await pipeline(feed)).currentVersion, await textOf(feed), (await pipeline(feed)).essential]).toEqual([3, "First", true]);
    expect((await pipeline(same)).currentVersion).toBe(1);
    expect(await db.client.appSavePoint.count()).toBe(before + 1);
    // It can be gone back on too.
    expect((await preview(await point(before))).app).toEqual([expect.stringMatching(/^book\.year added/)]);
  });

  // M72-T7e
  it("what the saved data doesn't allow: the preview says it, and Save all refuses it, with no data changed", async () => {
    await saveApp(appSource("Books", YEAR));
    const saved = await saveRow(db.client, appId, "book", { key: "One", value: { title: "One", year: 1999 } });
    const issue = { path: "book.year", message: "can't be removed: 1 item has a value" };
    expect((await preview(await point(1))).data).toEqual([issue]);
    expect((await preview(await point(2))).data).toEqual([]);

    const draft = await restore(await point(1));
    expect((await saveAll(draft.draftId).expect(409)).body).toMatchObject({ errors: [issue] });
    expect(await db.client.dataEntity.findMany({ where: { appId } })).toEqual([saved]);
    expect(await db.client.appVersion.count({ where: { appId } })).toBe(2);

    // Deleted since, it isn't in the way; restored again, the field comes back without it.
    await updateItem(db.client, appId, "book", "One", { value: { title: "One" } });
    await saveAll(draft.draftId).expect(201);
    const again = await restore(await point(2));
    expect(again.restored).toContain("Data deleted since doesn't come back.");
    await saveAll(again.draftId).expect(201);
    expect((await readItem(db.client, appId, "book", "One")).value).toEqual({ title: "One" });
  });

  // M74-T2c2: what refers to a pipeline names it by its acronym, which a new title doesn't change
  it("keeps the titles things have now; the App's buttons and what starts a pipeline name them by acronym", async () => {
    const feed = await newPipeline(pipelineSource("Feed", "Books"));
    const after = await newPipeline(pipelineSource("After", "Books", "First", "trigger: { on: run.finished, pipeline: feed }\n"));
    await saveApp(appSource("Books", "", "feed"));
    const then = await point(4);
    await addVersion(feed, pipelineSource("News", "Books", "Second"));
    await addVersion(after, pipelineSource("Later", "Books", "Second", "trigger: { on: run.finished, pipeline: feed }\n"));
    await saveApp(appSource("Library", YEAR, "feed"));

    const shown = await preview(then);
    expect(shown.app).toEqual(["book.year removed"]);
    expect(shown.pipelines.map((p) => p.name)).toEqual(["News", "Later"].sort());
    const draft = await restore(then);
    expect([draft.name, [...draft.pipelines].sort()]).toEqual(["Library", ["Later", "News"]]);
    expect(draft.source).toContain("run: feed");
    await saveAll(draft.draftId).expect(201);
    expect([(await pipeline(feed)).name, await textOf(feed)]).toEqual(["News", "First"]);
    expect((await pipeline(after)).current!.definition).toMatchObject({ title: "Later", app: "books", trigger: { pipeline: "feed" }, refs: { pipelines: { feed } } });
    expect(await db.client.pipeline.count()).toBe(2);
  });

  it("two pipelines that swapped names each get their own version back", async () => {
    const one = await newPipeline(pipelineSource("One", "Books", "I am one"));
    const two = await newPipeline(pipelineSource("Two", "Books", "I am two"));
    const then = await point(3);
    await addVersion(one, pipelineSource("Other", "Books", "changed"));
    await addVersion(two, pipelineSource("One", "Books", "changed"));
    await addVersion(one, pipelineSource("Two", "Books", "changed"));
    await saveAll((await restore(then)).draftId).expect(201);
    expect([(await pipeline(one)).name, await textOf(one)]).toEqual(["Two", "I am one"]);
    expect([(await pipeline(two)).name, await textOf(two)]).toEqual(["One", "I am two"]);
  });

  it("says which pipelines it can't restore, deleted or moved since, and leaves those and the newer ones as they are", async () => {
    const films = await newApp(appSource("Films"));
    const gone = await newPipeline(pipelineSource("Gone", "Books"));
    const moved = await newPipeline(pipelineSource("Moved", "Books"));
    const out = await newPipeline(pipelineSource("Out", "Books"));
    const then = await point(4);
    await agent.delete(`/api/pipelines/${gone}`).expect(204);
    await addVersion(moved, pipelineSource("Moved away", "Films", "Second"), films);
    // M77-T3c1: out of any App is refused; into another one, it is no longer in this one.
    await addVersion(out, pipelineSource("Out", "Films", "Second"), films);
    const newer = await newPipeline(pipelineSource("Newer", "Books"));
    await saveApp(appSource("Books", YEAR));

    expect(await preview(then)).toMatchObject({
      app: ["book.year removed"],
      pipelines: [],
      deleted: ["Gone"],
      moved: [{ name: "Moved away", app: "Films" }, { name: "Out", app: "Films" }],
      newer: ["Newer"],
    });
    const draft = await restore(then);
    expect(draft.pipelines).toEqual([]);
    expect(draft.restored).toContain("Deleted, so not restored: Gone. No longer in this App, so not restored: Moved away, Out.");
    await saveAll(draft.draftId).expect(201);
    expect(await Promise.all([moved, out, newer].map(async (id) => (await pipeline(id)).currentVersion))).toEqual([2, 2, 1]);
    expect(await db.client.pipeline.count({ where: { name: "Gone" } })).toBe(0);
  });

  it("Save all refuses it when a newer pipeline would break, and nothing is saved", async () => {
    await saveApp(`${appSource("Books")}  film:\n    key: title\n    fields:\n      title: { type: text, required: true }\n`);
    const reads = "steps:\n  - id: read\n    type: data.read\n    with: { type: film }\n";
    await newPipeline(pipelineSource("Newer", "Books").replace("steps:\n", reads));
    const draft = await restore(await point(1));
    const refused = await saveAll(draft.draftId).expect(409);
    expect(refused.text).toContain("Newer");
    expect(((await agent.get(`/api/apps/${appId}`)).body as AppDetailView).version).toBe(2);
    expect(((await agent.get(`/api/app-drafts/${draft.draftId}`)).body as AppDraftView).status).toBe("open");
  });

  it("says when what it starts was deleted and another pipeline has that acronym now", async () => {
    const feed = await newPipeline(pipelineSource("Feed", "Books"));
    const after = await newPipeline(pipelineSource("After", "Books", "First", "trigger: { on: run.finished, pipeline: feed }\n"));
    await saveApp(appSource("Books", "", "feed"));
    const then = await point(4);
    await addVersion(after, pipelineSource("After", "Books", "Second"));
    await saveApp(appSource("Books", "", "after"));
    await agent.delete(`/api/pipelines/${feed}`).expect(204);
    expect((await preview(then)).others).toEqual([]);
    await newPipeline(pipelineSource("Feed", "Books"));

    const others = ["A button of the App", '"After"'].map(
      (who) => `${who} refers to "feed", which was deleted: another pipeline has that acronym now, and would be used instead`,
    );
    expect((await preview(then)).others).toEqual(others);
    expect((await restore(then)).restored).toContain(others[1]);
  });

  it("from before there were save points, only the App is restored", async () => {
    const feed = await newPipeline(pipelineSource("Feed", "Books"));
    await saveApp(appSource("Books", YEAR));
    await asBefore();
    await saveApp(appSource("Books", YEAR + AUTHOR));
    await addVersion(feed, pipelineSource("Feed", "Books", "Second"));

    const { points, total } = await list();
    expect(total).toBe(4);
    expect(points.map((p) => [p.savePointId !== null, p.version, p.changes])).toEqual([
      [true, 3, ["Feed v2"]],
      [true, 3, ["App v3", expect.stringMatching(/^book\.author added/)]],
      [true, 2, ["App v2", "Feed v1"]],
      [false, 1, ["App v1"]],
    ]);
    expect(await preview({ version: 1 })).toMatchObject({ savePointId: null, pipelines: [], newer: [], app: ["book.year removed", "book.author removed"] });
    const draft = await restore({ version: 1 });
    expect([draft.pipelines, draft.restored]).toEqual([[], expect.stringContaining("Restored from version 1 of the App, without its pipelines.")]);
    // One that has a save point is restored with its pipelines, by it.
    await agent.post(`/api/apps/${appId}/restore/preview`).send({ version: 2 }).expect(404);
  });

  it("lists them a page at a time, each once, with what was saved and what left", async () => {
    const films = await newApp(appSource("Films"));
    const feed = await newPipeline(pipelineSource("Feed", "Books"));
    await saveApp(appSource("Books", YEAR));
    await saveApp(appSource("Books", YEAR + AUTHOR));
    await asBefore();
    await addVersion(feed, pipelineSource("Feed", "Books", "Second"));
    await addVersion(feed, pipelineSource("Feed", "Films", "Second"), films);
    const all = (await list()).points;
    expect(all.map((p) => p.changes[0])).toEqual(["Feed no longer in it", "Feed v2", "App v3", "App v2", "App v1"]);
    for (const limit of [1, 2, 3]) {
      const paged = [];
      for (let offset = 0; offset < all.length; offset += limit) paged.push(...(await list(`?offset=${offset}&limit=${limit}`)).points);
      expect(paged).toEqual(all);
    }
    await agent.get(`/api/apps/${appId}/restore?limit=1000`).expect(400);
  });

  it("not while the App has an open draft, when nothing would change, or for what isn't the App's", async () => {
    const other = await newApp(appSource("Films"));
    await saveApp(appSource("Books", YEAR));
    const [first, last] = [await point(1), await point(2)];
    expect((await agent.post(`/api/apps/${appId}/restore`).send(last).expect(422)).text).toContain("Nothing to restore");
    await agent.post(`/api/apps/${other}/restore`).send(first).expect(404);
    await agent.post(`/api/apps/${other}/restore/preview`).send(first).expect(404);
    await agent.post(`/api/apps/${appId}/restore`).send({ ...first, version: 1 }).expect(400);

    const draft = await restore(first);
    expect((await preview(first)).openDraftId).toBe(draft.draftId);
    expect((await agent.post(`/api/apps/${appId}/restore`).send(first).expect(409)).text).toContain("has an open draft: save or discard it first");
    expect(await db.client.appDraft.count()).toBe(1);
    await agent.post(`/api/app-drafts/${draft.draftId}/discard`).expect(204);
    await restore(first);
  });

  it("waits for a save of the App, and starts from the versions saved by it; Save all says what is saved after", async () => {
    const feed = await newPipeline(pipelineSource("Feed", "Books"));
    await saveApp(appSource("Books", YEAR));
    const then = await point(2);
    const save = await holding(db.client, async (tx) => {
      await lockAppAlone(tx, appId, 5_000);
      const version = await tx.appVersion.create({ data: { appId, version: 3, definition: { pages: [] }, source: appSource("Books", YEAR + AUTHOR) } });
      await tx.app.update({ where: { appId }, data: { currentVersionId: version.appVersionId } });
    });
    const restoring = sent(agent.post(`/api/apps/${appId}/restore`).send(then));
    await waiting(db.client);
    await save.letGo();
    const response = await restoring;
    expect(response.status).toBe(201);
    const { draftId } = response.body as { draftId: string };
    const { baseVersionId } = await db.client.appDraft.findUniqueOrThrow({ where: { appDraftId: draftId } });
    expect(baseVersionId).toBe((await db.client.app.findUniqueOrThrow({ where: { appId } })).currentVersionId);

    await agent.post(`/api/app-drafts/${draftId}/discard`).expect(204);
    await addVersion(feed, pipelineSource("Feed", "Books", "Second"));
    const draft = await restore(then);
    await addVersion(feed, pipelineSource("Feed", "Books", "Third"));
    const asked = (await saveAll(draft.draftId).expect(409)).body as AppDraftConflictView;
    expect(asked.changedSince).toEqual([expect.stringContaining('"Feed"')]);
  });

  it("not while the builder answers in a chat: its answer would replace the draft", async () => {
    await saveApp(appSource("Books", YEAR));
    const chat = (await agent.post("/api/builder/chats").send({ appId }).expect(201)).body as BuilderChatView;
    let answer!: () => void;
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    const held = jest.spyOn(llm, "send").mockImplementationOnce((request) => {
      asked();
      return new Promise<ChatResponse>((resolve) => (answer = () => resolve(say("Done.")(request))));
    });
    const message = sent(agent.post(`/api/builder/chats/${chat.chatId}/messages`).send({ text: "Add a field." }));
    await reached;
    try {
      expect((await agent.post(`/api/apps/${appId}/restore`).send(await point(1)).expect(409)).text).toContain("The builder is answering in a chat");
      // Looking changes nothing.
      await preview(await point(1));
    } finally {
      // Whatever failed: the api can't close while it waits for this.
      answer();
      held.mockRestore();
    }
    expect((await message).status).toBe(200);
    expect(await db.client.appDraft.count()).toBe(0);

    // Nor does an answer begin while it is being opened.
    const save = await holding(db.client, (tx) => lockAppAlone(tx, appId, 5_000));
    const restoring = sent(agent.post(`/api/apps/${appId}/restore`).send(await point(1)));
    await waiting(db.client);
    const refused = await agent.post(`/api/builder/chats/${chat.chatId}/messages`).send({ text: "Add a field." }).expect(409);
    expect(refused.text).toContain("A draft is being restored");
    await save.letGo();
    expect((await restoring).status).toBe(201);
    llm.answer(say("Here."));
    await agent.post(`/api/builder/chats/${chat.chatId}/messages`).send({ text: "What is in the draft?" }).expect(200);
  });
});
