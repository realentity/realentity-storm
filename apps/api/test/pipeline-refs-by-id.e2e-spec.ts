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
import { inApp } from "./support/in-app";

const appSource = (run = "") => `title: Reading list
icon: book
types:
  book:
    key: title
    fields:
      title: { type: text, required: true }
${run ? `pages:\n  - list: book\n    actions:\n      - { label: Start, run: ${run} }\n` : ""}`;
/** M77-T3c1: in the Work App, unless `more` names another. */
const pipelineSource = (title: string, text = "First", more = "") => `title: ${title}
${/^app:/m.test(more) ? "" : "app: work\n"}${more}steps:
  - id: tell
    type: notify.telegram
    with: { text: "${text}" }
`;
const follower = (follows: string, text = "Done") => pipelineSource("After jobs", text, `trigger: { on: run.finished, pipeline: ${follows} }\n`);

// M72-T10 (references by id): what a version names of other pipelines is held by id; nothing binds itself later.
// M74-T2c2: it names them by acronym, which never changes: a new title changes nothing there.
describe("references to pipelines, by id", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });
  beforeEach(async () => {
    // M77-T3c1: every pipeline is in an App; these name each other bare, in the same one.
    await agent.post("/api/apps").send({ source: "title: Work\n" }).expect(201);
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

  const newPipeline = async (source: string) => (await agent.post("/api/pipelines").send(inApp(source)).expect(201)).body as PipelineDetailView;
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

  it("A2: a button naming a pipeline that isn't there stays bound to none when one of that acronym is saved later", async () => {
    const app = (await agent.post("/api/apps").send({ source: appSource("work/weekly_digest") }).expect(201)).body as AppDetailView;
    expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
    const unrelated = await newPipeline(pipelineSource("Weekly digest", "Something else entirely"));
    expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
    await agent.post(`/api/apps/${app.appId}/actions/book/0`).send({}).expect(404);

    // Its next save asks; the answer is a version of its own, though the text is the same.
    const asked = (await agent.put(`/api/apps/${app.appId}`).send({ source: appSource("work/weekly_digest") }).expect(409)).body as ReferenceConflictView;
    expect(asked.questions).toEqual([{ reference: "pipeline", text: "work/weekly_digest", held: null, match: { id: unrelated.pipelineId, name: "Weekly digest" } }]);
    await agent.put(`/api/apps/${app.appId}`).send({ source: appSource("work/weekly_digest"), bindings: { pipelines: { "work/weekly_digest": null } } }).expect(422);
    await agent
      .put(`/api/apps/${app.appId}`)
      .send({ source: appSource("work/weekly_digest"), bindings: { pipelines: { "work/weekly_digest": unrelated.pipelineId } } })
      .expect(200);
    expect(await appRefs(app.appId)).toEqual({ pipelines: { "work/weekly_digest": unrelated.pipelineId } });
    const app2 = await db.client.app.findUniqueOrThrow({ where: { appId: app.appId } });
    expect((await db.client.appVersion.findUniqueOrThrow({ where: { appVersionId: app2.currentVersionId! } })).changeSummary).toBe(
      '"work/weekly_digest" is the pipeline "Weekly digest"',
    );
  });

  it("A3: a run.finished naming a pipeline that isn't there stays bound to none; its next save asks", async () => {
    const watcher = await newPipeline(follower("jobs"));
    expect((await current(watcher.pipelineId)).refs).toEqual({});
    const jobs = await newPipeline(pipelineSource("Jobs", "Not the jobs you meant"));
    expect((await current(watcher.pipelineId)).refs).toEqual({});

    const asked = (await save(watcher.pipelineId, follower("jobs", "Second")).expect(409)).body as ReferenceConflictView;
    expect(asked).toEqual({
      message: '"jobs" named no pipeline when this was saved, and names one now: choose whether it is the one. Nothing was saved',
      questions: [{ reference: "pipeline", text: "jobs", held: null, match: { id: jobs.pipelineId, name: "Jobs" } }],
    });
    // Chosen as none: saved, and it follows none.
    await save(watcher.pipelineId, follower("jobs", "Second"), { jobs: null }).expect(201);
    expect(await current(watcher.pipelineId)).toMatchObject({ version: 2, refs: {} });
    // Chosen: a version of its own, though the text is the same.
    await save(watcher.pipelineId, follower("jobs", "Second"), { jobs: jobs.pipelineId }).expect(201);
    expect(await current(watcher.pipelineId)).toEqual({ version: 3, refs: { jobs: jobs.pipelineId }, summary: '"jobs" is the pipeline "Jobs"' });
    await save(watcher.pipelineId, follower("jobs", "Second")).expect(422);
  });

  // M74-T2c2: what replaced "the name it had, now another's, is asked": an acronym never changes, so there is nothing to ask.
  it("a pipeline followed keeps it by its acronym after its title changed, though another has that title now", async () => {
    const jobs = await newPipeline(pipelineSource("Jobs"));
    const watcher = await newPipeline(follower("jobs"));
    expect((await current(watcher.pipelineId)).refs).toEqual({ jobs: jobs.pipelineId });
    await save(jobs.pipelineId, pipelineSource("Jobs daily")).expect(201);
    const other = await newPipeline(pipelineSource("Jobs", "Another"));
    expect(other.acronym).toBe("jobs_2");

    // The editor shows it as written; saved so, it is kept, and nothing is asked.
    const shown = ((await agent.get(`/api/pipelines/${watcher.pipelineId}`).expect(200)).body as PipelineDetailView).current!.definition.trigger;
    expect(shown).toMatchObject({ pipeline: "jobs" });
    await save(watcher.pipelineId, follower("jobs", "Second")).expect(201);
    expect((await current(watcher.pipelineId)).refs).toEqual({ jobs: jobs.pipelineId });
  });

  it("a new App's buttons start the pipelines chosen for them, whatever their acronyms", async () => {
    const other = await newPipeline(pipelineSource("Something else"));
    const app = (await agent
      .post("/api/apps")
      .send({ source: appSource("work/weekly_digest"), bindings: { pipelines: { "work/weekly_digest": other.pipelineId } } })
      .expect(201)).body as AppDetailView;
    expect(await appRefs(app.appId)).toEqual({ pipelines: { "work/weekly_digest": other.pipelineId } });
  });

  it("a save of several binds among itself only the ones it names, never another", async () => {
    const app = (await agent.post("/api/apps").send({ source: appSource("daily") }).expect(201)).body as AppDetailView;
    expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
    const other = await newPipeline(pipelineSource("Other"));
    const { userId } = await db.client.app.findUniqueOrThrow({ where: { appId: app.appId } });
    const apps = api.app.get(AppsService);
    await apps.bindWithin(userId, app.appId, [other.pipelineId]);
    expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
    // Its own pipeline of that acronym, saved with it: the button is bound to it.
    const own = await newPipeline(pipelineSource("Daily", "Its own", "app: reading_list\n"));
    expect(own.acronym).toBe("daily");
    expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
    await apps.bindWithin(userId, app.appId, [own.pipelineId]);
    expect(await appRefs(app.appId)).toEqual({ pipelines: { daily: own.pipelineId } });
  });

  it("a slot moved to its App keeps the pipelines it holds, one with another title since too", async () => {
    await agent.post("/api/apps").send({ source: appSource() }).expect(201);
    const jobs = await newPipeline(pipelineSource("Jobs"));
    const watcher = await newPipeline(`title: Status after jobs
app: reading_list
trigger: { on: run.finished, pipeline: work/jobs }
steps:
  - id: feed
    type: http.fetch
    with: { url: "https://status.example.org/feed", headers: { X-Key: "{{cred:status}}" } }
policy: { allowedDomains: [status.example.org] }
`);
    await save(jobs.pipelineId, pipelineSource("Jobs daily")).expect(201);
    await agent.post(`/api/pipelines/${watcher.pipelineId}/needs/status/app`).expect(201);
    expect(await current(watcher.pipelineId)).toMatchObject({ version: 2, refs: { "work/jobs": jobs.pipelineId } });
  });

  // M72-T10 (decided 2026-12-04): a save of several asks nothing; what it would ask is kept as held, and said
  describe("a save of several", () => {
    const changeSummary = async (appId: string) => {
      const app = await db.client.app.findUniqueOrThrow({ where: { appId } });
      return (await db.client.appVersion.findUniqueOrThrow({ where: { appVersionId: app.currentVersionId! } })).changeSummary;
    };

    it("Save all keeps a button bound to none so, though a pipeline of its acronym was saved since, and says so", async () => {
      const app = (await agent.post("/api/apps").send({ source: appSource("work/weekly_digest") }).expect(201)).body as AppDetailView;
      await agent.put(`/api/apps/${app.appId}`).send({ source: `${appSource("work/weekly_digest")}description: Books\n` }).expect(200);
      await newPipeline(pipelineSource("Weekly digest"));
      const { points } = (await agent.get(`/api/apps/${app.appId}/restore`).expect(200)).body as { points: { savePointId: string }[] };
      const { draftId } = (await agent.post(`/api/apps/${app.appId}/restore`).send({ savePointId: points.at(-1)!.savePointId }).expect(201)).body as {
        draftId: string;
      };
      await agent.post(`/api/app-drafts/${draftId}/save`).send({}).expect(201);
      expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
      expect(await changeSummary(app.appId)).toContain('"work/weekly_digest" left with no pipeline, as it was: choose it in the editor');
    });

    it("an import of a changed App keeps a button bound to none so, and says so", async () => {
      const app = (await agent.post("/api/apps").send({ source: appSource("work/weekly_digest") }).expect(201)).body as AppDetailView;
      await newPipeline(pipelineSource("Weekly digest"));
      await agent.post("/api/bundles").send({ text: `${appSource("work/weekly_digest")}description: Books\n`, mode: "update" }).expect(201);
      expect(await appRefs(app.appId)).toEqual({ pipelines: {} });
      expect(await changeSummary(app.appId)).toContain('"work/weekly_digest" left with no pipeline, as it was: choose it in the editor');
    });

    it("an import keeps the pipeline a trigger follows as held, by id, its title changed since", async () => {
      const jobs = await newPipeline(pipelineSource("Jobs"));
      const watcher = await newPipeline(follower("jobs"));
      await save(jobs.pipelineId, pipelineSource("Jobs daily")).expect(201);
      await newPipeline(pipelineSource("Jobs", "Another"));
      await agent.post("/api/bundles").send({ text: follower("jobs", "Imported"), mode: "update" }).expect(201);
      expect(await current(watcher.pipelineId)).toMatchObject({ version: 2, refs: { jobs: jobs.pipelineId } });
    });
  });

  it("one chosen that isn't there is refused; the review screen says what saving asks", async () => {
    const watcher = await newPipeline(follower("jobs"));
    await save(watcher.pipelineId, follower("jobs", "Second"), { jobs: "00000000-0000-4000-8000-000000000000" }).expect(404);
    const jobs = await newPipeline(pipelineSource("Jobs"));
    const compiled = (await agent.post("/api/pipelines/compile").send({ source: follower("jobs", "Second"), pipelineId: watcher.pipelineId }).expect(200))
      .body as CompilePipelineResponse;
    expect(compiled.result.ok && compiled.result.warnings).toContainEqual({
      path: "",
      message: '"jobs" named no pipeline when this was saved, and names one now: choose whether it is the one',
    });
    const chosen = (await agent
      .post("/api/pipelines/compile")
      .send({ source: follower("jobs", "Second"), pipelineId: watcher.pipelineId, bindings: { pipelines: { jobs: jobs.pipelineId } } })
      .expect(200)).body as CompilePipelineResponse;
    expect(chosen.result.ok && chosen.result.definition.refs?.pipelines).toEqual({ jobs: jobs.pipelineId });
  });

  // M72-T10: the designer's check says what each button's pipeline is bound to, by id, and what a save would ask
  describe("the App check", () => {
    const check = async (body: object) => (await agent.post("/api/apps/check").send(body).expect(201)).body as AppCheckView;

    it("a button bound to none, though one has its acronym now: none, and what a save asks; one picked: bound, and a change", async () => {
      const app = (await agent.post("/api/apps").send({ source: appSource("work/weekly_digest") }).expect(201)).body as AppDetailView;
      const digest = await newPipeline(pipelineSource("Weekly digest"));
      expect(await check({ source: appSource("work/weekly_digest"), appId: app.appId })).toMatchObject({
        buttons: {},
        asked: ['"work/weekly_digest" named no pipeline when this was saved, and names one now: choose whether it is the one'],
        changes: [],
      });
      const picked = await check({ source: appSource("work/weekly_digest"), appId: app.appId, bindings: { pipelines: { "work/weekly_digest": digest.pipelineId } } });
      expect(picked).toMatchObject({ buttons: { "work/weekly_digest": digest.pipelineId }, asked: [], changes: ['"work/weekly_digest" is the pipeline "Weekly digest"'] });
    });

    it("one held: bound; another picked, or none, is a change", async () => {
      const digest = await newPipeline(pipelineSource("Weekly digest"));
      const other = await newPipeline(pipelineSource("Other"));
      const app = (await agent.post("/api/apps").send({ source: appSource("work/weekly_digest") }).expect(201)).body as AppDetailView;
      expect(await check({ source: appSource("work/weekly_digest"), appId: app.appId })).toMatchObject({ buttons: { "work/weekly_digest": digest.pipelineId }, asked: [] });
      const moved = await check({ source: appSource("work/other"), appId: app.appId, bindings: { pipelines: { "work/other": other.pipelineId } } });
      expect(moved).toMatchObject({ buttons: { "work/other": other.pipelineId }, asked: [] });
      expect(moved.changes).toContain('"work/other" is the pipeline "Other"');
      const none = await check({ source: appSource("work/weekly_digest"), appId: app.appId, bindings: { pipelines: { "work/weekly_digest": null } } });
      expect(none).toMatchObject({ buttons: {}, asked: [], changes: ['"work/weekly_digest" is no pipeline'] });
    });

    it("a new App's: the pipeline of that acronym, nothing asked; one picked that isn't there is refused", async () => {
      const digest = await newPipeline(pipelineSource("Weekly digest"));
      expect(await check({ source: appSource("work/weekly_digest") })).toMatchObject({ buttons: { "work/weekly_digest": digest.pipelineId }, asked: [], changes: [] });
      await agent
        .post("/api/apps/check")
        .send({ source: appSource("work/weekly_digest"), bindings: { pipelines: { "work/weekly_digest": "00000000-0000-4000-8000-000000000000" } } })
        .expect(404);
    });

    it("an App that doesn't read: no buttons, nothing asked", async () => {
      expect(await check({ source: "title: [" })).toMatchObject({ ok: false, buttons: {}, asked: [] });
    });
  });
});
