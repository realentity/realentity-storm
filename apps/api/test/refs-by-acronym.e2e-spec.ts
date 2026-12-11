import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type AppUseView, type BundleCheckView, type CompiledDefinition, type PipelineDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";

/** An App; `run`: its list's button. */
const APP = (title: string, run = "", more = "") => `title: ${title}
${more}types:
  book:
    key: title
    fields:
      title: { type: text, required: true }
${run ? `pages:\n  - list: book\n    actions:\n      - { label: Start, run: ${run} }\n` : ""}`;
/** A pipeline; `app`: its App's acronym; `trigger`: what starts it. */
const PIPELINE = (title: string, app: string | null, trigger = "") => `title: ${title}
${app ? `app: ${app}\n` : ""}${trigger ? `trigger: ${trigger}\n` : ""}steps:
  - id: tell
    type: notify.telegram
    with: { text: "${title}" }
`;
const follows = (ref: string) => `{ on: run.finished, pipeline: ${ref} }`;

// M74-T2c2: a reference names a pipeline by its acronym: its own App's, else one of no App's; app/pipeline, another
// App's. Bound by id when it is saved, as before (M72-T10).
describe("references by acronym", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });
  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });
  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const newApp = async (source: string) => (await agent.post("/api/apps").send({ source }).expect(201)).body as AppDetailView;
  const newPipeline = async (source: string) => (await agent.post("/api/pipelines").send({ source }).expect(201)).body as PipelineDetailView;
  const refsOf = async (pipelineId: string) => {
    const { currentVersionId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId } });
    return (await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: currentVersionId! } })).definition as unknown as CompiledDefinition;
  };
  const compile = async (source: string) =>
    ((await agent.post("/api/pipelines/compile").send({ source }).expect(200)).body as { result: { ok: boolean; warnings?: { message: string }[]; errors?: { path: string; message: string }[] } }).result;

  it("bare: its own App's pipeline; with none there, one of no App's; never another App's", async () => {
    await newApp(APP("Books"));
    await newApp(APP("Films"));
    const feed = await newPipeline(PIPELINE("Feed", "books"));
    const loose = await newPipeline(PIPELINE("Loose", null));
    const filmFeed = await newPipeline(PIPELINE("Film feed", "films"));
    expect([feed.acronym, loose.acronym, filmFeed.acronym]).toEqual(["feed", "loose", "film_feed"]);

    const own = await newPipeline(PIPELINE("After feed", "books", follows("feed")));
    expect((await refsOf(own.pipelineId)).refs).toMatchObject({ pipelines: { feed: feed.pipelineId } });
    const toLoose = await newPipeline(PIPELINE("After loose", "books", follows("loose")));
    expect((await refsOf(toLoose.pipelineId)).refs).toMatchObject({ pipelines: { loose: loose.pipelineId } });
    // Another App's, bare: none, and said so.
    expect((await compile(PIPELINE("After film feed", "books", follows("film_feed")))).warnings?.map((w) => w.message)).toContain(
      'There is no pipeline "film_feed" chosen: it starts none until one is',
    );
    const notTheirs = await newPipeline(PIPELINE("After film feed", "books", follows("film_feed")));
    expect((await refsOf(notTheirs.pipelineId)).refs?.pipelines).toEqual({});
    // One of no App never names an App's bare either.
    const outside = await newPipeline(PIPELINE("Outside", null, follows("feed")));
    expect((await refsOf(outside.pipelineId)).refs?.pipelines).toEqual({});
  });

  it("app/pipeline: that App's, from another App or from none; an App that isn't there, none", async () => {
    await newApp(APP("Books"));
    await newApp(APP("Films"));
    const feed = await newPipeline(PIPELINE("Feed", "books"));
    const fromFilms = await newPipeline(PIPELINE("After books", "films", follows("books/feed")));
    expect((await refsOf(fromFilms.pipelineId)).refs?.pipelines).toEqual({ "books/feed": feed.pipelineId });
    const fromNone = await newPipeline(PIPELINE("Also after books", null, follows("books/feed")));
    expect((await refsOf(fromNone.pipelineId)).refs?.pipelines).toEqual({ "books/feed": feed.pipelineId });
    const nowhere = await newPipeline(PIPELINE("After nothing", null, follows("music/feed")));
    expect((await refsOf(nowhere.pipelineId)).refs?.pipelines).toEqual({});
  });

  it("a title is no reference: the compiler refuses it", async () => {
    await newPipeline(PIPELINE("Feed", null));
    const result = await compile(PIPELINE("After", null, follows("Feed")));
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([{ path: "trigger.pipeline", message: `a pipeline's acronym (e.g. "send_reminder"), or another App's as app/pipeline` }]);
    expect((await compile(PIPELINE("After", null, follows("a/b/c")))).ok).toBe(false);
  });

  it("an App's button runs its pipeline by acronym, bound by id", async () => {
    const app = await newApp(APP("Books"));
    const feed = await newPipeline(PIPELINE("Feed", "books"));
    await agent.put(`/api/apps/${app.appId}`).send({ source: APP("Books", "feed") }).expect(200);
    const run = (await agent.post(`/api/apps/${app.appId}/actions/book/0`).send({}).expect(202)).body as { pipelineId: string };
    expect(run.pipelineId).toBe(feed.pipelineId);

    // A button bound to none starts none, though another of the App's is bound.
    const two = APP("Books").replace("types:", "pages:\n  - list: book\n    actions:\n      - { label: Start, run: feed }\n      - { label: Later, run: later }\ntypes:");
    await agent.put(`/api/apps/${app.appId}`).send({ source: two }).expect(200);
    const pressed = await agent.post(`/api/apps/${app.appId}/actions/book/1`).send({}).expect(404);
    expect((pressed.body as { message: string }).message).toBe('No pipeline is chosen for "later": choose it in the App');
  });

  const PACKAGE = `app:
  title: Shelf
types:
  book:
    key: title
    fields:
      title: { type: text, required: true }
pages:
  - list: book
    actions:
      - { label: Fetch, run: fetch-books }
pipelines:
  after:
    title: After
    trigger: { on: run.finished, pipeline: shelf/fetch_books }
    steps:
      - { id: tell, type: notify.telegram, with: { text: After } }
  fetch-books:
    title: Fetch books
    steps:
      - { id: tell, type: notify.telegram, with: { text: Fetch } }
`;

  it("an App file: its keys are its pipelines' acronyms; a copy gets free ones, and what names them follows", async () => {
    const first = (await agent.post("/api/bundles").send({ text: PACKAGE }).expect(201)).body as BundleCheckView;
    const fetch = await db.client.pipeline.findFirstOrThrow({ where: { appId: first.items[0].id! }, orderBy: { name: "desc" } });
    expect(fetch.acronym).toBe("fetch_books");
    const after = await db.client.pipeline.findFirstOrThrow({ where: { appId: first.items[0].id!, acronym: "after" } });
    expect((await refsOf(after.pipelineId)).trigger).toMatchObject({ pipeline: "shelf/fetch_books" });
    expect((await refsOf(after.pipelineId)).refs?.pipelines).toEqual({ "shelf/fetch_books": fetch.pipelineId });

    const copy = (await agent.post("/api/bundles").send({ text: PACKAGE, mode: "copy" }).expect(201)).body as BundleCheckView;
    const copyId = copy.items[0].id!;
    expect((await db.client.app.findUniqueOrThrow({ where: { appId: copyId } })).acronym).toBe("shelf_2");
    const copied = await db.client.pipeline.findMany({ where: { appId: copyId }, orderBy: { acronym: "asc" } });
    expect(copied.map((p) => p.acronym)).toEqual(["after_2", "fetch_books_2"]);
    const copiedAfter = await refsOf(copied[0].pipelineId);
    expect(copiedAfter.trigger).toMatchObject({ pipeline: "shelf_2/fetch_books_2" });
    expect(copiedAfter.refs?.pipelines).toEqual({ "shelf_2/fetch_books_2": copied[1].pipelineId });
    const detail = (await agent.get(`/api/apps/${copyId}`).expect(200)).body as AppDetailView;
    expect(detail.source).toContain("run: fetch_books_2");
    const run = (await agent.post(`/api/apps/${copyId}/actions/book/0`).send({}).expect(202)).body as { pipelineId: string };
    expect(run.pipelineId).toBe(copied[1].pipelineId);
  });

  it("a use names the App it reads by acronym: filled at install by that one, whatever its title", async () => {
    const bills = await newApp(`title: Home bills
acronym: bills
types:
  bill:
    key: bill_key
    fields:
      bill_key: { type: text }
      amount: { type: money }
`);
    await newApp(`title: Bills
types:
  bill:
    key: bill_key
    fields:
      bill_key: { type: text }
      amount: { type: money }
`);
    const report = await newApp(`title: Report
types:
  expense:
    key: id
    fields: { id: { type: text } }
uses:
  bill:
    from: { app: bills, type: bill }
    fields: [amount]
`);
    const uses = (await agent.get(`/api/apps/${report.appId}/uses`).expect(200)).body as AppUseView[];
    expect(uses[0].source).toMatchObject({ appId: bills.appId, app: "Home bills", type: "bill" });
    // A title there is no App's acronym: refused.
    await agent
      .post("/api/apps")
      .send({ source: `title: Other report\ntypes:\n  expense:\n    key: id\n    fields: { id: { type: text } }\nuses:\n  bill:\n    from: { app: Home bills, type: bill }\n    fields: [amount]\n` })
      .expect(400);
  });
});
