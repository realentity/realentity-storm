import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import {
  type AppCheckView,
  type AppDetailView,
  type CompilePipelineResponse,
  type CompiledDefinition,
  type PipelineDetailView,
  type ReferenceConflictView,
} from "@realentity/storm-shared";
import type request from "supertest";
import { AppsService } from "../src/apps/apps.service";
import { createTestApp, type TestApp } from "./support/test-app";

const appSource = (run = "") => `name: Reading list
icon: book
types:
  Book:
    key: title
    fields:
      title: { type: text, required: true }
${run ? `pages:\n  - list: Book\n    actions:\n      - { label: Start, run: ${run} }\n` : ""}`;
const pipelineSource = (name: string, text = "First", more = "") => `name: ${name}
${more}steps:
  - id: tell
    type: notify.telegram
    with: { text: "${text}" }
`;
const follower = (follows: string, text = "Done") => pipelineSource("After jobs", text, `trigger: { on: run.finished, pipeline: ${follows} }\n`);

// M72-T10 (references by id): what a version names of other pipelines is held by id; nothing binds itself later
describe("references to pipelines, by id", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });
  afterEach(async () => {
    // A Restore draft outlives its App (its appId set to null): left, it would be another spec's.
    await db.client.appDraft.deleteMany();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });
  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const newPipeline = async (source: string) => (await agent.post("/api/pipelines").send({ source }).expect(201)).body as PipelineDetailView;
  const save = (pipelineId: string, source: string, pipelines?: Record<string, string | null>) =>
    agent.post(`/api/pipelines/${pipelineId}/versions`).send({ source, ...(pipelines ? { bindings: { pipelines } } : {}) });
  const current = async (pipelineId: string) => {
    const pipeline = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.currentVersionId! } });
    return { version: version.version, refs: (version.definition as unknown as CompiledDefinition).refs?.pipelines, summary: version.changeSummary };
  };
  const appRefs = async (appId: string) => {
    const app = await db.client.app.findUniqueOrThrow({ where: { appId } });
    return (await db.client.appVersion.findUniqueOrThrow({ where: { appVersionId: app.currentVersionId! } })).refs;
  };

  it("A2: a button naming a pipeline that isn't there stays bound to none when one of that name is saved later", async () => {
    const app = (await agent.post("/api/apps").send({ source: appSource("Weekly digest") }).expect(201)).body as AppDetailView;
    expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
    const unrelated = await newPipeline(pipelineSource("Weekly digest", "Something else entirely"));
    expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
    await agent.post(`/api/apps/${app.appId}/actions/Book/0`).send({}).expect(404);

    // Its next save asks; the answer is a version of its own, though the text is the same.
    const asked = (await agent.put(`/api/apps/${app.appId}`).send({ source: appSource("Weekly digest") }).expect(409)).body as ReferenceConflictView;
    expect(asked.questions).toEqual([{ reference: "pipeline", text: "Weekly digest", held: null, match: { id: unrelated.pipelineId, name: "Weekly digest" } }]);
    await agent.put(`/api/apps/${app.appId}`).send({ source: appSource("Weekly digest"), bindings: { pipelines: { "Weekly digest": null } } }).expect(422);
    await agent
      .put(`/api/apps/${app.appId}`)
      .send({ source: appSource("Weekly digest"), bindings: { pipelines: { "Weekly digest": unrelated.pipelineId } } })
      .expect(200);
    expect(await appRefs(app.appId)).toEqual({ pipelines: { "Weekly digest": unrelated.pipelineId } });
    const app2 = await db.client.app.findUniqueOrThrow({ where: { appId: app.appId } });
    expect((await db.client.appVersion.findUniqueOrThrow({ where: { appVersionId: app2.currentVersionId! } })).changeSummary).toBe(
      '"Weekly digest" is the pipeline "Weekly digest"',
    );
  });

  it("A3: a run.finished naming a pipeline that isn't there stays bound to none; its next save asks", async () => {
    const watcher = await newPipeline(follower("Jobs"));
    expect((await current(watcher.pipelineId)).refs).toEqual({});
    const jobs = await newPipeline(pipelineSource("Jobs", "Not the jobs you meant"));
    expect((await current(watcher.pipelineId)).refs).toEqual({});

    const asked = (await save(watcher.pipelineId, follower("Jobs", "Second")).expect(409)).body as ReferenceConflictView;
    expect(asked).toEqual({
      message: '"Jobs" named no pipeline when this was saved, and names one now: choose whether it is the one. Nothing was saved',
      questions: [{ reference: "pipeline", text: "Jobs", held: null, match: { id: jobs.pipelineId, name: "Jobs" } }],
    });
    // Chosen as none: saved, and it follows none.
    await save(watcher.pipelineId, follower("Jobs", "Second"), { Jobs: null }).expect(201);
    expect(await current(watcher.pipelineId)).toMatchObject({ version: 2, refs: {} });
    // Chosen: a version of its own, though the text is the same.
    await save(watcher.pipelineId, follower("Jobs", "Second"), { Jobs: jobs.pipelineId }).expect(201);
    expect(await current(watcher.pipelineId)).toEqual({ version: 3, refs: { Jobs: jobs.pipelineId }, summary: '"Jobs" is the pipeline "Jobs"' });
    await save(watcher.pipelineId, follower("Jobs", "Second")).expect(422);
  });

  it("a pipeline followed keeps it under its name now; the name it had, now another's, is asked", async () => {
    const jobs = await newPipeline(pipelineSource("Jobs"));
    const watcher = await newPipeline(follower("Jobs"));
    expect((await current(watcher.pipelineId)).refs).toEqual({ Jobs: jobs.pipelineId });
    await save(jobs.pipelineId, pipelineSource("Jobs daily")).expect(201);
    await newPipeline(pipelineSource("Jobs", "Another"));

    // The editor shows it under the name it has now; saved so, it is kept.
    const shown = ((await agent.get(`/api/pipelines/${watcher.pipelineId}`).expect(200)).body as PipelineDetailView).current!.definition.trigger;
    expect(shown).toMatchObject({ pipeline: "Jobs daily" });
    await save(watcher.pipelineId, follower("Jobs daily", "Second")).expect(201);
    expect((await current(watcher.pipelineId)).refs).toEqual({ "Jobs daily": jobs.pipelineId });
  });

  it("the text from before a rename is asked, with the one held and the one of that name", async () => {
    const jobs = await newPipeline(pipelineSource("Jobs"));
    const watcher = await newPipeline(follower("Jobs"));
    await save(jobs.pipelineId, pipelineSource("Jobs daily")).expect(201);
    const other = await newPipeline(pipelineSource("Jobs", "Another"));
    const asked = (await save(watcher.pipelineId, follower("Jobs", "Second")).expect(409)).body as ReferenceConflictView;
    expect(asked.message).toBe('"Jobs" is "Jobs daily" now, and "Jobs" another pipeline: choose which it is. Nothing was saved');
    expect(asked.questions).toEqual([
      { reference: "pipeline", text: "Jobs", held: { id: jobs.pipelineId, name: "Jobs daily" }, match: { id: other.pipelineId, name: "Jobs" } },
    ]);
    await save(watcher.pipelineId, follower("Jobs", "Second"), { Jobs: other.pipelineId }).expect(201);
    expect((await current(watcher.pipelineId)).refs).toEqual({ Jobs: other.pipelineId });
  });

  it("a new App's buttons start the pipelines chosen for them, whatever they are called", async () => {
    const other = await newPipeline(pipelineSource("Something else"));
    const app = (await agent
      .post("/api/apps")
      .send({ source: appSource("Weekly digest"), bindings: { pipelines: { "Weekly digest": other.pipelineId } } })
      .expect(201)).body as AppDetailView;
    expect(await appRefs(app.appId)).toEqual({ pipelines: { "Weekly digest": other.pipelineId } });
  });

  it("a save of several binds among itself only what is bound to none", async () => {
    const digest = await newPipeline(pipelineSource("Weekly digest"));
    const app = (await agent.post("/api/apps").send({ source: appSource("Weekly digest") }).expect(201)).body as AppDetailView;
    const other = await newPipeline(pipelineSource("Other"));
    const { userId } = await db.client.app.findUniqueOrThrow({ where: { appId: app.appId } });
    await api.app.get(AppsService).bindWithin(userId, app.appId, { "Weekly digest": other.pipelineId });
    expect(await appRefs(app.appId)).toEqual({ pipelines: { "Weekly digest": digest.pipelineId } });
  });

  it("a version from before M39 held its names: saved again, they are found by them, nothing asked", async () => {
    const jobs = await newPipeline(pipelineSource("Jobs"));
    const watcher = await newPipeline(follower("Jobs"));
    const { currentVersionId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: watcher.pipelineId } });
    await db.client.$executeRaw`UPDATE "PipelineVersions" SET definition = definition - 'refs' WHERE "pipelineVersionId" = ${currentVersionId}::uuid`;
    await save(watcher.pipelineId, follower("Jobs", "Second")).expect(201);
    expect((await current(watcher.pipelineId)).refs).toEqual({ Jobs: jobs.pipelineId });
  });

  it("a slot moved to its App keeps the pipelines it holds, one renamed since too", async () => {
    await agent.post("/api/apps").send({ source: appSource() }).expect(201);
    const jobs = await newPipeline(pipelineSource("Jobs"));
    const watcher = await newPipeline(`name: Status after jobs
app: Reading list
trigger: { on: run.finished, pipeline: Jobs }
steps:
  - id: feed
    type: http.fetch
    with: { url: "https://status.example.org/feed", headers: { X-Key: "{{cred:status}}" } }
policy: { allowedDomains: [status.example.org] }
`);
    await save(jobs.pipelineId, pipelineSource("Jobs daily")).expect(201);
    await agent.post(`/api/pipelines/${watcher.pipelineId}/needs/status/app`).expect(201);
    expect(await current(watcher.pipelineId)).toMatchObject({ version: 2, refs: { Jobs: jobs.pipelineId } });
  });

  // M72-T10 (decided 2026-12-04): a save of several asks nothing; what it would ask is kept as held, and said
  describe("a save of several", () => {
    const changeSummary = async (appId: string) => {
      const app = await db.client.app.findUniqueOrThrow({ where: { appId } });
      return (await db.client.appVersion.findUniqueOrThrow({ where: { appVersionId: app.currentVersionId! } })).changeSummary;
    };

    it("Save all keeps a button bound to none so, though a pipeline of its name was saved since, and says so", async () => {
      const app = (await agent.post("/api/apps").send({ source: appSource("Weekly digest") }).expect(201)).body as AppDetailView;
      await agent.put(`/api/apps/${app.appId}`).send({ source: `${appSource("Weekly digest")}description: Books\n` }).expect(200);
      await newPipeline(pipelineSource("Weekly digest"));
      const { points } = (await agent.get(`/api/apps/${app.appId}/restore`).expect(200)).body as { points: { savePointId: string }[] };
      const { draftId } = (await agent.post(`/api/apps/${app.appId}/restore`).send({ savePointId: points.at(-1)!.savePointId }).expect(201)).body as {
        draftId: string;
      };
      await agent.post(`/api/app-drafts/${draftId}/save`).send({}).expect(201);
      expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
      expect(await changeSummary(app.appId)).toContain('"Weekly digest" left with no pipeline, as it was: choose it in the editor');
    });

    it("an import of a changed App keeps a button bound to none so, and says so", async () => {
      const app = (await agent.post("/api/apps").send({ source: appSource("Weekly digest") }).expect(201)).body as AppDetailView;
      await newPipeline(pipelineSource("Weekly digest"));
      await agent.post("/api/bundles").send({ text: `${appSource("Weekly digest")}description: Books\n`, mode: "update" }).expect(201);
      expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
      expect(await changeSummary(app.appId)).toContain('"Weekly digest" left with no pipeline, as it was: choose it in the editor');
    });

    it("an import keeps the pipeline a trigger follows as held, its name in the file the one it had", async () => {
      const jobs = await newPipeline(pipelineSource("Jobs"));
      const watcher = await newPipeline(follower("Jobs"));
      await save(jobs.pipelineId, pipelineSource("Jobs daily")).expect(201);
      await newPipeline(pipelineSource("Jobs", "Another"));
      await agent.post("/api/bundles").send({ text: follower("Jobs", "Imported"), mode: "update" }).expect(201);
      expect(await current(watcher.pipelineId)).toMatchObject({
        version: 2,
        refs: { Jobs: jobs.pipelineId },
        summary: expect.stringContaining('"Jobs" kept as the pipeline it was, "Jobs daily"') as unknown,
      });
    });
  });

  it("one chosen that isn't there is refused; the review screen says what saving asks", async () => {
    const watcher = await newPipeline(follower("Jobs"));
    await save(watcher.pipelineId, follower("Jobs", "Second"), { Jobs: "00000000-0000-4000-8000-000000000000" }).expect(404);
    const jobs = await newPipeline(pipelineSource("Jobs"));
    const compiled = (await agent.post("/api/pipelines/compile").send({ source: follower("Jobs", "Second"), pipelineId: watcher.pipelineId }).expect(200))
      .body as CompilePipelineResponse;
    expect(compiled.result.ok && compiled.result.warnings).toContainEqual({
      path: "",
      message: '"Jobs" named no pipeline when this was saved, and names one now: choose whether it is the one',
    });
    const chosen = (await agent
      .post("/api/pipelines/compile")
      .send({ source: follower("Jobs", "Second"), pipelineId: watcher.pipelineId, bindings: { pipelines: { Jobs: jobs.pipelineId } } })
      .expect(200)).body as CompilePipelineResponse;
    expect(chosen.result.ok && chosen.result.definition.refs?.pipelines).toEqual({ Jobs: jobs.pipelineId });
  });

  // M72-T10: the designer's check says what each button's pipeline is bound to, by id, and what a save would ask
  describe("the App check", () => {
    const check = async (body: object) => (await agent.post("/api/apps/check").send(body).expect(201)).body as AppCheckView;

    it("a button bound to none, though one has its name now: none, and what a save asks; one picked: bound, and a change", async () => {
      const app = (await agent.post("/api/apps").send({ source: appSource("Weekly digest") }).expect(201)).body as AppDetailView;
      const digest = await newPipeline(pipelineSource("Weekly digest"));
      expect(await check({ source: appSource("Weekly digest"), appId: app.appId })).toMatchObject({
        buttons: {},
        asked: ['"Weekly digest" named no pipeline when this was saved, and names one now: choose whether it is the one'],
        changes: [],
      });
      const picked = await check({ source: appSource("Weekly digest"), appId: app.appId, bindings: { pipelines: { "Weekly digest": digest.pipelineId } } });
      expect(picked).toMatchObject({ buttons: { "Weekly digest": digest.pipelineId }, asked: [], changes: ['"Weekly digest" is the pipeline "Weekly digest"'] });
    });

    it("one held: bound under its name now; another picked, or none, is a change", async () => {
      const digest = await newPipeline(pipelineSource("Weekly digest"));
      const other = await newPipeline(pipelineSource("Other"));
      const app = (await agent.post("/api/apps").send({ source: appSource("Weekly digest") }).expect(201)).body as AppDetailView;
      expect(await check({ source: appSource("Weekly digest"), appId: app.appId })).toMatchObject({ buttons: { "Weekly digest": digest.pipelineId }, asked: [] });
      const moved = await check({ source: appSource("Other"), appId: app.appId, bindings: { pipelines: { Other: other.pipelineId } } });
      expect(moved).toMatchObject({ buttons: { Other: other.pipelineId }, asked: [] });
      expect(moved.changes).toContain('"Other" is the pipeline "Other"');
      const none = await check({ source: appSource("Weekly digest"), appId: app.appId, bindings: { pipelines: { "Weekly digest": null } } });
      expect(none).toMatchObject({ buttons: {}, asked: [], changes: ['"Weekly digest" is no pipeline'] });
    });

    it("a new App's: the pipeline of that name, nothing asked; one picked that isn't there is refused", async () => {
      const digest = await newPipeline(pipelineSource("Weekly digest"));
      expect(await check({ source: appSource("Weekly digest") })).toMatchObject({ buttons: { "Weekly digest": digest.pipelineId }, asked: [], changes: [] });
      await agent
        .post("/api/apps/check")
        .send({ source: appSource("Weekly digest"), bindings: { pipelines: { "Weekly digest": "00000000-0000-4000-8000-000000000000" } } })
        .expect(404);
    });

    it("an App that doesn't read: no buttons, nothing asked", async () => {
      expect(await check({ source: "name: [" })).toMatchObject({ ok: false, buttons: {}, asked: [] });
    });
  });
});
