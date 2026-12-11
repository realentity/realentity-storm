import { apps as appResources, createPrismaConnection, StormSystemAppError, type PrismaConnection } from "@realentity/storm-db";
import {
  type AppDetailView,
  type AppMenuItem,
  type AppSummaryView,
  type BuilderChatView,
  type PipelineDetailView,
  type SystemAppView,
} from "@realentity/storm-shared";
import { exampleYaml } from "@realentity/storm-shared/example-files";
import { TestEnvironment } from "@realentity/storm-testing";
import type request from "supertest";
import { AppDraftsService } from "../src/builder/app-drafts.service";
import { PrismaService } from "../src/database/prisma.service";
import { createTestApp, type TestApp } from "./support/test-app";

const TYPES = "types:\n  item:\n    key: name\n    titleField: name\n    fields:\n      name: { type: text, required: true }\n";

// M77: Storm's own Apps can't be deleted, uninstalled, renamed or edited through the api (409, before anything goes);
// M77-T2b: they are listed with the user's, in the launcher too, each opening its own page.
describe("Storm's own Apps (M77)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    // It lists all the user's Apps: none left by a spec before it (M77-T3c1: small Apps come with many pipelines).
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany({ where: { kind: "USER" } });
  });

  beforeEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.appDraft.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const topics = () => appResources.system(db.client, { userId }, "topics");
  const conflict = (refused: string) => new StormSystemAppError("Topics", refused).message;
  const message = (response: { body: unknown }) => (response.body as { message: string }).message;

  it("M77-T2b: lists them among the user's, marked as Storm's, and isn't confused by their acronyms", async () => {
    await appResources.ensureSystem(db.client, { userId });
    const own = (await agent.post("/api/apps").send({ source: `title: Topics\n${TYPES}` }).expect(201))
      .body as AppDetailView;
    expect(own.acronym).toBe("topics_2");
    expect(
      ((await agent.get("/api/apps").expect(200)).body as AppSummaryView[]).map((app) => [app.name, app.acronym, app.system, app.icon, app.version]),
    ).toEqual([
      ["Daily digest", "daily_digest", "daily_digest", "news", null],
      ["Site recipes", "site_recipes", "site_recipes", "world", null],
      ["Topics", "topics", "topics", "tag", null],
      ["Topics", "topics_2", null, "list", 1],
    ]);
    await agent
      .post("/api/apps")
      .send({ source: `title: Mine\nacronym: daily_digest\n${TYPES}` })
      .expect(409);
  });

  it("refuses to delete or uninstall one before anything of it goes", async () => {
    const app = await topics();
    const pipeline = await db.client.pipeline.create({ data: { userId, appId: app.appId, name: "Tidy up", acronym: "tidy_up" } });
    expect(message(await agent.delete(`/api/apps/${app.appId}`).expect(409))).toBe(conflict("deleted"));
    expect(message(await agent.post(`/api/apps/${app.appId}/uninstall`).expect(409))).toBe(conflict("uninstalled"));
    await db.client.pipeline.delete({ where: { pipelineId: pipeline.pipelineId } });
    expect(message(await agent.delete(`/api/apps/${app.appId}`).expect(409))).toBe(conflict("deleted"));
    expect(await db.client.app.count({ where: { appId: app.appId } })).toBe(1);
  });

  it("refuses to save a text over one, or to open a draft of it", async () => {
    const app = await topics();
    expect(message(await agent.put(`/api/apps/${app.appId}`).send({ source: `title: Topics\n${TYPES}` }).expect(409))).toBe(conflict("edited"));
    const { chatId } = (await agent.post("/api/builder/chats").send({}).expect(201)).body as BuilderChatView;
    const change = { ids: { appId: app.appId, draftId: null, pipelines: {} }, appSource: JSON.stringify({ title: "Topics" }), pipelines: [], summary: null };
    await expect(
      api.app.get(PrismaService).client.$transaction((tx) => api.app.get(AppDraftsService).record(tx, userId, chatId, null, change)),
    ).rejects.toThrow(conflict("edited"));
    expect([await db.client.appVersion.count({ where: { appId: app.appId } }), await db.client.appDraft.count()]).toEqual([0, 0]);
  });

  it("M77-T2: saves a pipeline naming one into it, made if the user hasn't got it; its steps checked against no types", async () => {
    expect(await db.client.app.count({ where: { userId, systemKey: "daily_digest" } })).toBe(0);
    const digest = (await agent.post("/api/pipelines").send({ source: exampleYaml("daily-digest.yaml") }).expect(201)).body as PipelineDetailView;
    const app = await db.client.app.findFirstOrThrow({ where: { userId, systemKey: "daily_digest" } });
    expect((await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: digest.pipelineId } })).appId).toBe(app.appId);
    expect(await db.client.app.count({ where: { userId, systemKey: "daily_digest" } })).toBe(1);
    const refused = await agent
      .post("/api/pipelines")
      .send({ source: "title: Saves\napp: daily_digest\nsteps:\n  - id: s\n    type: data.save\n    with: { items: [], type: run }\n" })
      .expect(400);
    expect(JSON.stringify(refused.body)).toContain("run");
  });

  it("M77-T2b: in the launcher, opening their own pages, with what their pipelines wait for", async () => {
    const digest = (await agent.post("/api/pipelines").send({ source: exampleYaml("daily-digest.yaml") }).expect(201)).body as PipelineDetailView;
    const menu = (await agent.get("/api/apps/menu").expect(200)).body as AppMenuItem[];
    expect(menu.map((app) => [app.name, app.opens, app.pages.length, app.nothingOn])).toEqual([
      ["Daily digest", "/daily-digest", 0, true],
      ["Site recipes", "/recipes", 0, false],
      ["Topics", "/topics", 0, false],
    ]);
    await db.client.pipeline.update({ where: { pipelineId: digest.pipelineId }, data: { enabled: true } });
    // A proposal of its pipeline waiting for a decision: counted on its tile, not on the others'.
    const run = await db.client.run.create({
      data: { userId, pipelineVersionId: digest.current!.pipelineVersionId, trigger: "manual", status: "WAITING_FOR_USER" },
    });
    const gate = await db.client.step.create({ data: { runId: run.runId, stepKey: "gate", type: "gate.review", status: "WAITING", startedAt: new Date() } });
    await db.client.proposal.create({
      data: { userId, runId: run.runId, stepId: gate.stepId, stepKey: "digest", status: "PENDING_REVIEW", target: "me", originalPayload: {} },
    });
    expect(((await agent.get("/api/apps/menu").expect(200)).body as AppMenuItem[]).map((app) => [app.name, app.nothingOn, app.pending])).toEqual([
      ["Daily digest", false, 1],
      ["Site recipes", false, 0],
      ["Topics", false, 0],
    ]);
  });

  it("M77-T2b: one for its page, with its pipelines; none of another key", async () => {
    const before = (await agent.get("/api/apps/system/daily_digest").expect(200)).body as SystemAppView;
    expect(before).toMatchObject({ key: "daily_digest", title: "Daily digest", icon: "news", pipelines: [] });
    const digest = (await agent.post("/api/pipelines").send({ source: exampleYaml("daily-digest.yaml") }).expect(201)).body as PipelineDetailView;
    const after = (await agent.get("/api/apps/system/daily_digest").expect(200)).body as SystemAppView;
    expect([after.appId, after.pipelines.map((p) => [p.pipelineId, p.name, p.enabled])]).toEqual([before.appId, [[digest.pipelineId, "Daily digest", false]]]);
    expect(((await agent.get("/api/apps/system/topics").expect(200)).body as SystemAppView).pipelines).toEqual([]);
    await agent.get("/api/apps/system/nothing").expect(404);
  });

  it("pins one as any App", async () => {
    const app = await topics();
    await agent.put(`/api/apps/${app.appId}/pinned`).send({ pinned: true }).expect(204);
    const row = await db.client.app.findUniqueOrThrow({ where: { appId: app.appId } });
    expect([row.name, row.pinned]).toEqual(["Topics", true]);
  });
});
