import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type AppEntityView, type PipelineDetailView, type RunDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { itemKey, typeIdOf } from "./support/type-ids";

const APP = `
title: Job Search
types:
  job:
    key: url
    titleField: title
    stages:
      field: status
      initial: new
      states: [new, favorite]
      moves:
        - { from: new, to: [favorite] }
    fields:
      url: { type: url, required: true }
      title: { type: text, required: true }
      comments: { type: longtext, mine: true }
      cv: { type: file }
  company:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
pages:
  - form: job
    fields: [comments, cv]
  - view: job
    actions:
      - { label: Apply, run: job_submit }
`;

const SUBMIT = `
title: Job submit
app: job_search
trigger: { on: entity.action, type: job }
steps:
  - id: tell
    type: notify.telegram
    with: { text: "Apply to {{trigger.item.title}}" }
`;

const PLAIN = `
title: Plain
steps:
  - id: tell
    type: notify.telegram
    with: { text: "plain" }
`;

// M72-T7e: an App paused: no new run of it starts, its data can't be changed; the App and its pipelines can be saved
describe("pausing an App", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let appId: string;
  const url = "https://jobs.test/1";
  const page = () => `/api/apps/${appId}/pages/job/${encodeURIComponent(url)}`;
  const pause = async (paused: boolean) =>
    (await agent.put(`/api/apps/${appId}/paused`).send({ paused }).expect(200)).body as AppDetailView;
  const refused = (response: request.Response) =>
    expect((response.body as { message: string }).message).toMatch(/^"Job Search" is paused: /);

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    appId = ((await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView).appId;
    await db.client.dataEntity.create({
      data: { appId, typeId: await typeIdOf(db.client, appId, "job"), key: url, value: { url, title: "Developer" }, stage: "new", stageDates: {} },
    });
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  it("starts no new run of its pipelines, however asked, but a dry run; lists its runs not over; resuming turns nothing on", async () => {
    const submit = (await agent.post("/api/pipelines").send({ source: SUBMIT }).expect(201)).body as PipelineDetailView;
    const plain = (await agent.post("/api/pipelines").send({ source: PLAIN }).expect(201)).body as PipelineDetailView;
    // M72-T10: saved after the App, it is chosen for its button.
    await agent.put(`/api/apps/${appId}`).send({ source: APP, bindings: { pipelines: { job_submit: submit.pipelineId } } }).expect(200);
    const before = (await agent.post(`/api/pipelines/${submit.pipelineId}/runs`).send({}).expect(202)).body as RunDetailView;
    expect((await agent.get(`/api/apps/${appId}`).expect(200)).body).toMatchObject({ paused: null });

    const paused = await pause(true);
    expect(paused.paused).toMatchObject({
      since: expect.any(String) as string,
      runs: [{ runId: before.runId, pipeline: "Job submit", status: "QUEUED", dryRun: false }],
    });
    refused(await agent.post(`/api/pipelines/${submit.pipelineId}/runs`).send({}).expect(409));
    refused(await agent.post(`/api/apps/${appId}/actions/job/0`).send({ key: url }).expect(409));
    const dry = (await agent.post(`/api/pipelines/${submit.pipelineId}/runs`).send({ dryRun: true }).expect(202)).body as RunDetailView;
    expect(dry.dryRun).toBe(true);
    // Another App's pipeline, or one of none, isn't held.
    await agent.post(`/api/pipelines/${plain.pipelineId}/runs`).send({}).expect(202);
    // Pausing again keeps when it was paused.
    expect((await pause(true)).paused?.since).toBe(paused.paused?.since);

    // A failed run isn't retried meanwhile.
    await db.client.run.update({ where: { runId: before.runId }, data: { status: "FAILED" } });
    await db.client.step.create({ data: { runId: before.runId, stepKey: "pick", type: "data.filter", status: "FAILED", error: "x" } });
    refused(await agent.post(`/api/runs/${before.runId}/retry`).expect(409));

    expect((await pause(false)).paused).toBeNull();
    expect((await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: submit.pipelineId } })).enabled).toBe(false);
    await agent.post(`/api/pipelines/${submit.pipelineId}/runs`).send({}).expect(202);
    await agent.post(`/api/runs/${before.runId}/retry`).expect(202);
  });

  it("its data can't be changed on its pages, which say since when, nor a file uploaded, nor a list moved into it; the App and its pipelines can still be saved", async () => {
    await pause(true);
    const entity = (await agent.get(page()).expect(200)).body as AppEntityView;
    expect(entity.paused).toEqual(expect.any(String));
    refused(
      await agent
        .put(`${page()}/values`)
        .send({ values: { comments: "Ready" } })
        .expect(409),
    );
    refused(await agent.put(`${page()}/stage`).send({ to: "favorite" }).expect(409));
    refused(
      await agent
        .post(`/api/apps/${appId}/pages/company`)
        .send({ values: { name: "Acme" } })
        .expect(409),
    );
    refused(await agent.delete(page()).expect(409));
    refused(
      await agent
        .post(`/api/apps/${appId}/files`)
        .field("type", "job")
        .field("field", "cv")
        .attach("file", Buffer.from("%PDF-1.4\n%%EOF\n"), "cv.pdf")
        .expect(409),
    );
    refused(await agent.post(`/api/apps/${appId}/import`).send({ collection: "jobs", type: "job" }).expect(409));
    expect(await db.client.appFile.count({ where: { appId } })).toBe(0);
    expect(await db.client.dataEntity.findMany({ where: { appId, type: { acronym: "company" } } })).toEqual([]);
    expect(await db.client.dataEntity.findUniqueOrThrow({ where: await itemKey(db.client, appId, "job", url) })).toMatchObject({
      stage: "new",
      mine: {},
    });

    const changed = APP.replace("comments: { type: longtext, mine: true }", "comments: { type: longtext, mine: true, label: Notes }");
    expect(((await agent.put(`/api/apps/${appId}`).send({ source: changed }).expect(200)).body as AppDetailView).version).toBe(2);
    await agent.post("/api/pipelines").send({ source: SUBMIT }).expect(201);

    await pause(false);
    expect(((await agent.get(page()).expect(200)).body as AppEntityView).paused).toBeNull();
    await agent
      .put(`${page()}/values`)
      .send({ values: { comments: "Ready" } })
      .expect(200);
  });
});
