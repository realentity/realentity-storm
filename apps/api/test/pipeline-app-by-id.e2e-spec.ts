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

const appSource = (name: string, type = "Book") => `name: ${name}
icon: book
types:
  ${type}:
    key: title
    fields:
      title: { type: text, required: true }
`;
const pipelineSource = (app: string | null, text = "First", name = "Book feed") => `name: ${name}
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
  const newPipeline = async (source: string) => (await agent.post("/api/pipelines").send({ source }).expect(201)).body as PipelineDetailView;
  const save = (pipelineId: string, source: string, bindings?: { app?: string | null }) =>
    agent.post(`/api/pipelines/${pipelineId}/versions`).send({ source, ...(bindings ? { bindings } : {}) });
  /** The App its current version is in, by id, and the text it was saved with. */
  const inApp = async (pipelineId: string) => {
    const pipeline = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.currentVersionId! } });
    const definition = version.definition as unknown as CompiledDefinition;
    return { version: version.version, appId: definition.refs?.appId ?? null, app: definition.app ?? null };
  };

  it("A1: saved with the text from before its App was renamed, after another App took that name: asked, not moved", async () => {
    const reading = await newApp(appSource("Reading list"));
    const feed = await newPipeline(pipelineSource("Reading list"));
    await agent.put(`/api/apps/${reading.appId}`).send({ source: appSource("Books") }).expect(200);
    const other = await newApp(appSource("Reading list", "Novel"));

    const asked = await save(feed.pipelineId, pipelineSource("Reading list", "Second")).expect(409);
    expect(asked.body).toEqual({
      message: 'It is in "Books", and the text names "Reading list", another App of yours: choose its App. Nothing was saved',
      questions: [{ reference: "app", text: "Reading list", held: { id: reading.appId, name: "Books" }, match: { id: other.appId, name: "Reading list" } }],
    } satisfies ReferenceConflictView);
    expect(await inApp(feed.pipelineId)).toEqual({ version: 1, appId: reading.appId, app: "Reading list" });

    // Answered in the selector: kept in Books, by its id, under its name now.
    await save(feed.pipelineId, pipelineSource("Reading list", "Second"), { app: reading.appId }).expect(201);
    expect(await inApp(feed.pipelineId)).toEqual({ version: 2, appId: reading.appId, app: "Books" });
  });

  it("a renamed App keeps its pipelines: the text under its name now is saved, and the old one is asked", async () => {
    const reading = await newApp(appSource("Reading list"));
    const feed = await newPipeline(pipelineSource("Reading list"));
    await agent.put(`/api/apps/${reading.appId}`).send({ source: appSource("Books") }).expect(200);
    // The editor opens it with the App's name now.
    expect(((await agent.get(`/api/pipelines/${feed.pipelineId}`).expect(200)).body as PipelineDetailView).current?.definition.app).toBe("Books");
    await save(feed.pipelineId, pipelineSource("Books", "Second")).expect(201);
    expect(await inApp(feed.pipelineId)).toEqual({ version: 2, appId: reading.appId, app: "Books" });

    const asked = (await save(feed.pipelineId, pipelineSource("Reading list", "Third")).expect(409)).body as ReferenceConflictView;
    expect(asked.questions).toEqual([{ reference: "app", text: "Reading list", held: { id: reading.appId, name: "Books" }, match: null }]);
    expect(asked.message).toBe('It is in "Books", and the text names "Reading list", which isn\'t an App of yours: choose its App. Nothing was saved');
  });

  it("A5: moved to another App by its text: asked; moved when chosen", async () => {
    const reading = await newApp(appSource("Reading list"));
    const films = await newApp(appSource("Films"));
    const feed = await newPipeline(pipelineSource("Reading list"));

    const asked = (await save(feed.pipelineId, pipelineSource("Films", "Second")).expect(409)).body as ReferenceConflictView;
    expect(asked.questions).toEqual([{ reference: "app", text: "Films", held: { id: reading.appId, name: "Reading list" }, match: { id: films.appId, name: "Films" } }]);
    expect(await inApp(feed.pipelineId)).toMatchObject({ version: 1, appId: reading.appId });

    await save(feed.pipelineId, pipelineSource("Films", "Second"), { app: films.appId }).expect(201);
    expect(await inApp(feed.pipelineId)).toEqual({ version: 2, appId: films.appId, app: "Films" });
    expect(((await agent.get(`/api/apps/${films.appId}`).expect(200)).body as AppDetailView).pipelines.map((p) => p.name)).toEqual(["Book feed"]);
  });

  it("taken out of its App by its text: asked; out when chosen", async () => {
    const reading = await newApp(appSource("Reading list"));
    const feed = await newPipeline(pipelineSource("Reading list"));
    const asked = (await save(feed.pipelineId, pipelineSource(null, "Second")).expect(409)).body as ReferenceConflictView;
    expect(asked.questions).toEqual([{ reference: "app", text: null, held: { id: reading.appId, name: "Reading list" }, match: null }]);
    expect(asked.message).toBe('It is in "Reading list", and the text names no App: choose its App. Nothing was saved');

    await save(feed.pipelineId, pipelineSource(null, "Second"), { app: null }).expect(201);
    expect(await inApp(feed.pipelineId)).toEqual({ version: 2, appId: null, app: null });
  });

  it("chosen in a selector, whatever its text says; an App that isn't there is refused", async () => {
    const reading = await newApp(appSource("Reading list"));
    const created = (await agent.post("/api/pipelines").send({ source: pipelineSource(null), bindings: { app: reading.appId } }).expect(201))
      .body as PipelineDetailView;
    expect(await inApp(created.pipelineId)).toEqual({ version: 1, appId: reading.appId, app: "Reading list" });

    const loose = (await agent.post("/api/pipelines").send({ source: pipelineSource("Reading list", "x", "Loose"), bindings: { app: null } }).expect(201))
      .body as PipelineDetailView;
    expect(await inApp(loose.pipelineId)).toEqual({ version: 1, appId: null, app: null });

    const gone = "00000000-0000-4000-8000-000000000000";
    await agent.post("/api/pipelines").send({ source: pipelineSource(null, "x", "Other"), bindings: { app: gone } }).expect(404);
    await save(created.pipelineId, pipelineSource("Reading list", "Second"), { app: gone }).expect(404);
    expect(await inApp(created.pipelineId)).toMatchObject({ version: 1 });
  });

  it("with nothing held, the App its text names: a new pipeline, or one in no App", async () => {
    const reading = await newApp(appSource("Reading list"));
    const feed = await newPipeline(pipelineSource("Reading list"));
    expect(await inApp(feed.pipelineId)).toMatchObject({ appId: reading.appId });

    const loose = await newPipeline(pipelineSource(null, "First", "Loose"));
    await save(loose.pipelineId, pipelineSource("Reading list", "Second", "Loose")).expect(201);
    expect(await inApp(loose.pipelineId)).toMatchObject({ version: 2, appId: reading.appId });
  });

  it("the review screen, the builder's check and a dry run ask as a save does", async () => {
    const reading = await newApp(appSource("Reading list"));
    await newApp(appSource("Films"));
    const feed = await newPipeline(pipelineSource("Reading list"));
    const message = 'It is in "Reading list", and the text names "Films", another App of yours: choose its App';

    const compiled = (await agent.post("/api/pipelines/compile").send({ source: pipelineSource("Films", "Second"), pipelineId: feed.pipelineId }).expect(200))
      .body as CompilePipelineResponse;
    expect(compiled.result.ok && compiled.result.warnings).toContainEqual({ path: "app", message });
    const chosen = (await agent
      .post("/api/pipelines/compile")
      .send({ source: pipelineSource("Films", "Second"), pipelineId: feed.pipelineId, bindings: { app: reading.appId } })
      .expect(200)).body as CompilePipelineResponse;
    expect(chosen.result.ok && chosen.result.warnings.filter((w) => w.path === "app")).toEqual([]);
    expect(chosen.result.ok && chosen.result.definition.refs?.appId).toBe(reading.appId);

    const userId = (await db.client.user.findFirstOrThrow({ orderBy: { dateCreated: "asc" } })).userId;
    expect(await api.app.get(PipelinesService).problems(userId, pipelineSource("Films", "Second"), feed.pipelineId)).toContainEqual({ path: "app", message });

    const dry = await agent.post("/api/pipelines/dry-run").send({ source: pipelineSource("Films", "Second"), pipelineId: feed.pipelineId }).expect(409);
    expect((dry.body as ReferenceConflictView).questions[0]).toMatchObject({ text: "Films", held: { id: reading.appId } });
  });

  it("one only dry-run holds its draft's App; a saved one its version's, not its draft's", async () => {
    const reading = await newApp(appSource("Reading list"));
    await newApp(appSource("Films"));
    const tried = (await agent.post("/api/pipelines/dry-run").send({ source: pipelineSource("Reading list") }).expect(202)).body as {
      pipeline: PipelineDetailView;
    };
    const asked = (await save(tried.pipeline.pipelineId, pipelineSource("Films")).expect(409)).body as ReferenceConflictView;
    expect(asked.questions[0]).toMatchObject({ text: "Films", held: { id: reading.appId } });

    const feed = await newPipeline(pipelineSource("Reading list", "First", "Saved feed"));
    await agent
      .post("/api/pipelines/dry-run")
      .send({ source: pipelineSource(null, "Tried", "Saved feed"), pipelineId: feed.pipelineId, bindings: { app: null } })
      .expect(202);
    await save(feed.pipelineId, pipelineSource(null, "Second", "Saved feed")).expect(409);
    await save(feed.pipelineId, pipelineSource("Reading list", "Second", "Saved feed")).expect(201);
  });

  it("moving a slot to the App after the App was renamed keeps it in the App", async () => {
    const ops = await newApp(appSource("Ops"));
    const source = `name: Status
app: Ops
steps:
  - id: feed
    type: http.fetch
    with: { url: "https://status.example.org/feed", headers: { X-Key: "{{cred:status}}" } }
policy: { allowedDomains: [status.example.org] }
`;
    const status = await newPipeline(source);
    await agent.put(`/api/apps/${ops.appId}`).send({ source: appSource("Operations") }).expect(200);
    await agent.post(`/api/pipelines/${status.pipelineId}/needs/status/app`).expect(201);
    expect(await inApp(status.pipelineId)).toEqual({ version: 2, appId: ops.appId, app: "Operations" });
  });
});
