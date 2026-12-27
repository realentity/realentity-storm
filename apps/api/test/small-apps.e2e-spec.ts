import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type PipelineDetailView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";

const PIPELINE = (title: string, more = "") => `title: ${title}
${more}steps:
  - id: say
    type: notify.telegram
    with: { text: "hello" }
`;

// M77-T3a: every pipeline in an App: a small App (no types) for one that keeps nothing, made with it when it is new
describe("small Apps (M77-T3a)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany({ where: { kind: "USER" } });
  });

  // And after: the next suite finds none of them.
  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany({ where: { kind: "USER" } });
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const userApps = () =>
    db.client.app.findMany({
      where: { userId, kind: "USER" },
      select: { appId: true, name: true, acronym: true },
      orderBy: [{ name: "asc" }, { acronym: "asc" }],
    });

  it("an App may have no types: a title is enough", async () => {
    const app = (await agent.post("/api/apps").send({ source: "title: Morning note\n" }).expect(201)).body as AppDetailView;
    expect([app.name, app.acronym, app.types, app.version]).toEqual(["Morning note", "morning_note", [], 1]);
    const written = (await agent.post("/api/apps").send({ source: "title: Evening note\ntypes: {}\n" }).expect(201)).body as AppDetailView;
    expect(written.types).toEqual([]);
  });

  it("a new pipeline in a new App of its own: made with it, titled as it, the pipeline's text naming it", async () => {
    const saved = (
      await agent
        .post("/api/pipelines")
        .send({ source: PIPELINE("Cold weather"), newApp: true })
        .expect(201)
    ).body as PipelineDetailView;
    const [app] = await userApps();
    expect([app.name, app.acronym]).toEqual(["Cold weather", "cold_weather"]);
    const pipeline = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: saved.pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.currentVersionId! } });
    expect([pipeline.appId, (version.definition as { app?: string }).app]).toEqual([app.appId, "cold_weather"]);

    // Another of the same title: another App, its acronym made free.
    await agent
      .post("/api/pipelines")
      .send({ source: PIPELINE("Cold weather"), newApp: true })
      .expect(201);
    expect((await userApps()).map((a) => a.acronym)).toEqual(["cold_weather", "cold_weather_2"]);
  });

  it("an App's title is at most 60 characters: a longer pipeline's App gets its first 60", async () => {
    const title = `A long one ${"x".repeat(80)}`;
    await agent
      .post("/api/pipelines")
      .send({ source: PIPELINE(title), newApp: true })
      .expect(201);
    expect((await userApps()).map((a) => a.name)).toEqual([title.slice(0, 60)]);
  });

  it("refuses one that names its App, or has no title; one that doesn't save leaves no App", async () => {
    await agent.post("/api/apps").send({ source: "title: Notes\n" }).expect(201);
    await agent
      .post("/api/pipelines")
      .send({ source: PIPELINE("Named", "app: notes\n"), newApp: true })
      .expect(400);
    await agent.post("/api/pipelines").send({ source: "steps: []\n", newApp: true }).expect(400);
    await agent.post("/api/pipelines").send({ source: "title: [not, text]\n", newApp: true }).expect(400);
    await agent.post("/api/pipelines").send({ source: ": not yaml :\n  - [", newApp: true }).expect(400);
    await agent
      .post("/api/pipelines")
      .send({ source: PIPELINE("Broken").replace("notify.telegram", "no.such.step"), newApp: true })
      .expect(400);
    expect((await userApps()).map((a) => a.name)).toEqual(["Notes"]);
    expect(await db.client.pipeline.count()).toBe(0);
  });
  it("a new pipeline's first dry run in a new App of its own: made with its draft; the save then goes to it", async () => {
    const dry = (
      await agent
        .post("/api/pipelines/dry-run")
        .send({ source: PIPELINE("Tide times"), newApp: true })
        .expect(202)
    ).body as {
      pipeline: PipelineDetailView;
    };
    const [app] = await userApps();
    expect([app.name, dry.pipeline.draft?.definition.app, dry.pipeline.draft?.definition.refs?.appId]).toEqual([
      "Tide times",
      "tide_times",
      app.appId,
    ]);
    // The editor writes it in: the save is the pipeline's next version, in that App, and makes no other.
    await agent
      .post(`/api/pipelines/${dry.pipeline.pipelineId}/versions`)
      .send({ source: PIPELINE("Tide times", "app: tide_times\n") })
      .expect(201);
    expect((await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: dry.pipeline.pipelineId } })).appId).toBe(app.appId);
    // Once it has a pipeline, newApp asks nothing more of it.
    await agent
      .post("/api/pipelines/dry-run")
      .send({ source: PIPELINE("Tide times", "app: tide_times\n"), pipelineId: dry.pipeline.pipelineId, newApp: true })
      .expect(202);
    expect((await userApps()).map((a) => a.name)).toEqual(["Tide times"]);
  });

  it("a dry run in a new App of a text that doesn't compile, or names its App, makes none", async () => {
    await agent
      .post("/api/pipelines/dry-run")
      .send({ source: PIPELINE("Broken").replace("notify.telegram", "no.such.step"), newApp: true })
      .expect(400);
    await agent.post("/api/apps").send({ source: "title: Notes\n" }).expect(201);
    await agent
      .post("/api/pipelines/dry-run")
      .send({ source: PIPELINE("Named", "app: notes\n"), newApp: true })
      .expect(400);
    expect((await userApps()).map((a) => a.name)).toEqual(["Notes"]);
    expect(await db.client.pipeline.count()).toBe(0);
  });
});
