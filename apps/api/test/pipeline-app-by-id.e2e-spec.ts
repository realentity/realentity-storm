import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import {
  type AppDetailView,
  type CompilePipelineResponse,
  type CompiledDefinition,
  type PipelineDetailView,
  type ReferenceConflictView,
} from "@realentity/storm-shared";
import type request from "supertest";
import { PipelinesService } from "../src/pipelines/pipelines.service";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp as toSave } from "./support/in-app";

const appSource = (name: string, type = "book") => `title: ${name}
icon: book
types:
  ${type}:
    key: title
    fields:
      title: { type: text, required: true }
`;
/** `app`: the App's acronym (M74-T2c1). */
const pipelineSource = (app: string | null, text = "First", name = "Book feed") => `title: ${name}
${app ? `app: ${app}\n` : ""}steps:
  - id: tell
    type: notify.telegram
    with: { text: "${text}" }
`;

// M72-T10 (references by id): a pipeline's App is held by id; its text never moves it by a name, a save asks first
describe("a pipeline's App, by id", () => {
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
  const newPipeline = async (source: string) => (await agent.post("/api/pipelines").send(toSave(source)).expect(201)).body as PipelineDetailView;
  const save = (pipelineId: string, source: string, bindings?: { app?: string | null }) =>
    agent.post(`/api/pipelines/${pipelineId}/versions`).send({ source, ...(bindings ? { bindings } : {}) });
  /** The App its current version is in, by id, and the text it was saved with. */
  const inApp = async (pipelineId: string) => {
    const pipeline = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.currentVersionId! } });
    const definition = version.definition as unknown as CompiledDefinition;
    return { version: version.version, appId: definition.refs?.appId ?? null, app: definition.app ?? null };
  };

  // M74-T2c1: the text names an App by its acronym, which a rename doesn't change.
  it("A1: saved with the text from before its App was renamed, after another App took that title: still its App, nothing asked", async () => {
    const reading = await newApp(appSource("Reading list"));
    const feed = await newPipeline(pipelineSource("reading_list"));
    await agent.put(`/api/apps/${reading.appId}`).send({ source: appSource("Books") }).expect(200);
    const other = await newApp(appSource("Reading list", "novel"));
    expect(other.acronym).toBe("reading_list_2");

    await save(feed.pipelineId, pipelineSource("reading_list", "Second")).expect(201);
    expect(await inApp(feed.pipelineId)).toEqual({ version: 2, appId: reading.appId, app: "reading_list" });
  });

  it("a renamed App keeps its pipelines: the editor shows it by its acronym; an acronym of none is asked", async () => {
    const reading = await newApp(appSource("Reading list"));
    const feed = await newPipeline(pipelineSource("reading_list"));
    await agent.put(`/api/apps/${reading.appId}`).send({ source: appSource("Books") }).expect(200);
    expect(((await agent.get(`/api/pipelines/${feed.pipelineId}`).expect(200)).body as PipelineDetailView).current?.definition.app).toBe("reading_list");

    const asked = (await save(feed.pipelineId, pipelineSource("books", "Third")).expect(409)).body as ReferenceConflictView;
    expect(asked.questions).toEqual([{ reference: "app", text: "books", held: { id: reading.appId, name: "Books" }, match: null }]);
    expect(asked.message).toBe('It is in "Books", and the text names "books", which isn\'t an App of yours: choose its App. Nothing was saved');
  });

  it("A5: moved to another App by its text: asked; moved when chosen", async () => {
    const reading = await newApp(appSource("Reading list"));
    const films = await newApp(appSource("Films"));
    const feed = await newPipeline(pipelineSource("reading_list"));

    const asked = (await save(feed.pipelineId, pipelineSource("films", "Second")).expect(409)).body as ReferenceConflictView;
    expect(asked.questions).toEqual([{ reference: "app", text: "films", held: { id: reading.appId, name: "Reading list" }, match: { id: films.appId, name: "Films" } }]);
    expect(await inApp(feed.pipelineId)).toMatchObject({ version: 1, appId: reading.appId });

    await save(feed.pipelineId, pipelineSource("films", "Second"), { app: films.appId }).expect(201);
    expect(await inApp(feed.pipelineId)).toEqual({ version: 2, appId: films.appId, app: "films" });
    expect(((await agent.get(`/api/apps/${films.appId}`).expect(200)).body as AppDetailView).pipelines.map((p) => p.name)).toEqual(["Book feed"]);
  });

  it("taken out of its App by its text: asked; out of any, refused when chosen (M77)", async () => {
    const reading = await newApp(appSource("Reading list"));
    const feed = await newPipeline(pipelineSource("reading_list"));
    const asked = (await save(feed.pipelineId, pipelineSource(null, "Second")).expect(409)).body as ReferenceConflictView;
    expect(asked.questions).toEqual([{ reference: "app", text: null, held: { id: reading.appId, name: "Reading list" }, match: null }]);
    expect(asked.message).toBe('It is in "Reading list", and the text names no App: choose its App. Nothing was saved');

    await save(feed.pipelineId, pipelineSource(null, "Second"), { app: null }).expect(400);
    expect(await inApp(feed.pipelineId)).toEqual({ version: 1, appId: reading.appId, app: "reading_list" });
  });

  it("chosen in a selector, whatever its text says; none, or an App that isn't there, is refused", async () => {
    const reading = await newApp(appSource("Reading list"));
    const created = (await agent.post("/api/pipelines").send(toSave(pipelineSource(null), { bindings: { app: reading.appId } })).expect(201))
      .body as PipelineDetailView;
    expect(await inApp(created.pipelineId)).toEqual({ version: 1, appId: reading.appId, app: "reading_list" });

    // M77-T3c1: every pipeline is in an App.
    await agent.post("/api/pipelines").send(toSave(pipelineSource("reading_list", "x", "Loose"), { bindings: { app: null } })).expect(400);
    expect(await db.client.pipeline.count({ where: { name: "Loose" } })).toBe(0);

    const gone = "00000000-0000-4000-8000-000000000000";
    await agent.post("/api/pipelines").send(toSave(pipelineSource(null, "x", "Other"), { bindings: { app: gone } })).expect(404);
    await save(created.pipelineId, pipelineSource("reading_list", "Second"), { app: gone }).expect(404);
    expect(await inApp(created.pipelineId)).toMatchObject({ version: 1 });
  });

  it("with nothing held, the App its text names; a new one that names none is refused (M77)", async () => {
    const reading = await newApp(appSource("Reading list"));
    const feed = await newPipeline(pipelineSource("reading_list"));
    expect(await inApp(feed.pipelineId)).toMatchObject({ appId: reading.appId });

    const refused = await agent.post("/api/pipelines").send({ source: pipelineSource(null, "First", "Loose") }).expect(400);
    expect(refused.body).toMatchObject({ errors: [{ path: "app" }] });
    await agent.post("/api/pipelines/dry-run").send({ source: pipelineSource(null, "First", "Loose") }).expect(400);
    expect(await db.client.pipeline.count({ where: { name: "Loose" } })).toBe(0);
  });

  it("the review screen, the builder's check and a dry run ask as a save does", async () => {
    const reading = await newApp(appSource("Reading list"));
    await newApp(appSource("Films"));
    const feed = await newPipeline(pipelineSource("reading_list"));
    const message = 'It is in "Reading list", and the text names "films", another App of yours: choose its App';

    const compiled = (await agent.post("/api/pipelines/compile").send({ source: pipelineSource("films", "Second"), pipelineId: feed.pipelineId }).expect(200))
      .body as CompilePipelineResponse;
    expect(compiled.result.ok && compiled.result.warnings).toContainEqual({ path: "app", message });
    const chosen = (await agent
      .post("/api/pipelines/compile")
      .send({ source: pipelineSource("films", "Second"), pipelineId: feed.pipelineId, bindings: { app: reading.appId } })
      .expect(200)).body as CompilePipelineResponse;
    expect(chosen.result.ok && chosen.result.warnings.filter((w) => w.path === "app")).toEqual([]);
    expect(chosen.result.ok && chosen.result.definition.refs?.appId).toBe(reading.appId);

    const userId = (await db.client.user.findFirstOrThrow({ orderBy: { dateCreated: "asc" } })).userId;
    expect(await api.app.get(PipelinesService).problems(userId, pipelineSource("films", "Second"), feed.pipelineId)).toContainEqual({ path: "app", message });

    const dry = await agent.post("/api/pipelines/dry-run").send(toSave(pipelineSource("films", "Second"), { pipelineId: feed.pipelineId })).expect(409);
    expect((dry.body as ReferenceConflictView).questions[0]).toMatchObject({ text: "films", held: { id: reading.appId } });
  });

  it("one only dry-run holds its draft's App; a saved one its version's, not its draft's", async () => {
    const reading = await newApp(appSource("Reading list"));
    await newApp(appSource("Films"));
    const tried = (await agent.post("/api/pipelines/dry-run").send(toSave(pipelineSource("reading_list"))).expect(202)).body as {
      pipeline: PipelineDetailView;
    };
    const asked = (await save(tried.pipeline.pipelineId, pipelineSource("films")).expect(409)).body as ReferenceConflictView;
    expect(asked.questions[0]).toMatchObject({ text: "films", held: { id: reading.appId } });

    const feed = await newPipeline(pipelineSource("reading_list", "First", "Saved feed"));
    await agent
      .post("/api/pipelines/dry-run")
      .send(toSave(pipelineSource(null, "Tried", "Saved feed"), { pipelineId: feed.pipelineId, bindings: { app: null } }))
      .expect(400);
    await save(feed.pipelineId, pipelineSource(null, "Second", "Saved feed")).expect(409);
    await save(feed.pipelineId, pipelineSource("reading_list", "Second", "Saved feed")).expect(201);
  });

  it("moving a slot to the App after the App was renamed keeps it in the App", async () => {
    const ops = await newApp(appSource("Ops"));
    const source = `title: Status
app: ops
steps:
  - id: feed
    type: http.fetch
    with: { url: "https://status.example.org/feed", headers: { X-Key: "{{cred:status}}" } }
policy: { allowedDomains: [status.example.org] }
`;
    const status = await newPipeline(source);
    await agent.put(`/api/apps/${ops.appId}`).send({ source: appSource("Operations") }).expect(200);
    await agent.post(`/api/pipelines/${status.pipelineId}/needs/status/app`).expect(201);
    expect(await inApp(status.pipelineId)).toEqual({ version: 2, appId: ops.appId, app: "ops" });
  });
});
