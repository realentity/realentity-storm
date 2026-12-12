import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { QUEUES } from "@realentity/storm-queue";
import { type AppDetailView, type AppEntityView, type CompiledDefinition, type PipelineDetailView, type RunDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { createRow, fieldIdOf, itemKey, readRow, stateIdOf, typeIdOf, updateRow } from "./support/type-ids";
import { inApp, inItsApp } from "./support/in-app";

const APP = `
title: Job Search
types:
  job:
    key: url
    titleField: title
    stages:
      field: status
      initial: new
      states: [new, favorite, applied, rejected]
      moves:
        - { from: new, to: [favorite, rejected] }
        - { from: favorite, to: [applied, rejected] }
    fields:
      url: { type: url, required: true }
      title: { type: text, required: true }
      favorite: { type: yesno, mine: true }
      comments: { type: longtext, mine: true }
      rating: { type: number, mine: true }
  company:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
      email: { type: email }
pages:
  - form: job
    fields: [comments, rating]
  - view: job
    actions:
      - { label: Apply, run: job_submit, when: { status: favorite } }
      - { label: Wrong, run: plain }
  - list: job
    actions:
      - { label: Check now, run: plain }
`;

const SUBMIT = `
title: Job submit
app: job_search
trigger: { on: entity.action, type: job }
steps:
  - id: tell
    type: notify.telegram
    with: { text: "Apply to {{trigger.item.title}}: {{trigger.item.comments}}" }
`;

const PLAIN = `
title: Plain
steps:
  - id: tell
    type: notify.telegram
    with: { text: "plain" }
`;

// M32-I1 (the user's half), S1: forms, stage moves, entities of a type of mine, buttons
describe("entity actions", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let appId: string;
  const url = "https://jobs.test/1";
  const page = () => `/api/apps/${appId}/pages/job/${encodeURIComponent(url)}`;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    appId = ((await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView).appId;
    await createRow(db.client, {
      data: {
        appId,
        typeId: await typeIdOf(db.client, appId, "job"),
        key: url,
        value: { url, title: "Developer" },
        stage: "new",
        stageDates: { new: "2026-11-01T00:00:00.000Z" },
      },
    });
    await db.client.$executeRaw`DELETE FROM pgboss.job WHERE name = ${QUEUES.events}`;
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

  const events = () =>
    db.client.$queryRaw<
      { data: { data: Record<string, unknown> } }[]
    >`SELECT data FROM pgboss.job WHERE name = ${QUEUES.events} ORDER BY created_on`;

  it("saves the user's fields on the form, each as its kind, and tells the App's pipelines", async () => {
    const saved = (
      await agent
        .put(`${page()}/values`)
        .send({ values: { comments: "Looks good", rating: "4" } })
        .expect(200)
    ).body as AppEntityView;
    expect(saved.mine).toEqual({ comments: "Looks good", rating: 4 });
    expect(saved.row.value).toMatchObject({ title: "Developer", comments: "Looks good", rating: 4, status: "new" });
    expect((await events()).map((e) => e.data.data)).toEqual([
      expect.objectContaining({ app: "Job Search", type: "job", key: url, changed: ["comments", "rating"], by: "me", stage: null }),
    ]);

    const cleared = (
      await agent
        .put(`${page()}/values`)
        .send({ values: { rating: null } })
        .expect(200)
    ).body as AppEntityView;
    expect(cleared.mine).toEqual({ comments: "Looks good" });

    // S1: only the user's fields, and only those on the form; each value as its kind.
    const wrong = await agent
      .put(`${page()}/values`)
      .send({ values: { title: "Hacked", favorite: true, rating: "lots" } })
      .expect(400);
    expect((wrong.body as { errors: unknown[] }).errors).toEqual([
      { path: "title", message: "isn't on this form" },
      { path: "favorite", message: "isn't on this form" },
      { path: "rating", message: "isn't a number" },
    ]);
    expect((await readRow(db.client, { where: { key: url } })).value).toEqual({ url, title: "Developer" });
  });

  it("moves the stage as the user's moves allow, keeping when it first reached each state", async () => {
    expect(((await agent.get(page()).expect(200)).body as AppEntityView).stage).toEqual({
      value: "new",
      moves: ["favorite", "rejected"],
      dates: { new: "2026-11-01T00:00:00.000Z" },
    });
    await agent.put(`${page()}/stage`).send({ to: "applied" }).expect(409);
    const moved = (await agent.put(`${page()}/stage`).send({ to: "favorite" }).expect(200)).body as AppEntityView;
    expect(moved.stage).toMatchObject({ value: "favorite", moves: ["applied", "rejected"] });
    expect(Object.keys(moved.stage!.dates)).toEqual(["new", "favorite"]);
    expect(moved.actions).toEqual([0, 1]);
    expect((await events()).map((e) => e.data.data)).toEqual([
      expect.objectContaining({ changed: ["status"], by: "me", stage: { from: "new", to: "favorite" } }),
    ]);
  });

  it("an entity's button starts its pipeline with the entity, only while `when` holds; a list's starts a manual run", async () => {
    const submit = (await agent.post("/api/pipelines").send(inApp(SUBMIT)).expect(201)).body as PipelineDetailView;
    const plain = (await agent.post("/api/pipelines").send(inApp(PLAIN)).expect(201)).body as PipelineDetailView;
    // M72-T10: saved after the App, they are chosen for its buttons.
    const pipelines = { job_submit: submit.pipelineId, plain: plain.pipelineId };
    await agent.put(`/api/apps/${appId}`).send({ source: APP, bindings: { pipelines } }).expect(200);
    await agent.post(`/api/apps/${appId}/actions/job/0`).send({ key: url }).expect(409);
    await agent.put(`${page()}/stage`).send({ to: "favorite" }).expect(200);
    await agent
      .put(`${page()}/values`)
      .send({ values: { comments: "Ready" } })
      .expect(200);
    const run = (await agent.post(`/api/apps/${appId}/actions/job/0`).send({ key: url }).expect(202)).body as RunDetailView;
    expect(run.pipelineId).toBe(submit.pipelineId);
    const stored = await db.client.run.findUniqueOrThrow({ where: { runId: run.runId } });
    expect([stored.trigger, stored.triggerData]).toEqual([
      "view",
      {
        app: "Job Search",
        type: "job",
        key: url,
        item: { url, title: "Developer", status: "favorite", comments: "Ready" },
        action: "Apply",
      },
    ]);
    // Plain isn't triggered by entity.action.
    await agent.post(`/api/apps/${appId}/actions/job/1`).send({ key: url }).expect(409);
    await agent.post(`/api/apps/${appId}/actions/job/0`).send({}).expect(202);
    await agent.post(`/api/apps/${appId}/actions/job/7`).send({}).expect(404);
  });

  // M74-T5c: a pipeline's version holds the App's types it names by id, with all their fields' and states' ids; a
  // button starts it only while they are still those.
  it("a version holds its types by id; a button refuses one with a field removed and made again since", async () => {
    const submit = (await agent.post("/api/pipelines").send(inApp(SUBMIT)).expect(201)).body as PipelineDetailView;
    const plain = (await agent.post("/api/pipelines").send(inApp(PLAIN)).expect(201)).body as PipelineDetailView;
    const bindings = { pipelines: { job_submit: submit.pipelineId, plain: plain.pipelineId } };
    await agent.put(`/api/apps/${appId}`).send({ source: APP, bindings }).expect(200);
    const held = async (pipelineId = submit.pipelineId) => {
      const { currentVersionId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId } });
      const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: currentVersionId! } });
      return (version.definition as unknown as CompiledDefinition).refs?.types;
    };
    const fields = ["url", "title", "favorite", "comments", "rating", "status"];
    const states = ["new", "favorite", "applied", "rejected"];
    const ids = async () => ({
      job: {
        id: await typeIdOf(db.client, appId, "job"),
        fields: Object.fromEntries(await Promise.all(fields.map(async (f): Promise<[string, string]> => [f, await fieldIdOf(db.client, appId, "job", f)]))),
        states: Object.fromEntries(await Promise.all(states.map(async (s): Promise<[string, string]> => [s, await stateIdOf(db.client, appId, "job", s)]))),
      },
    });
    // Only the type it names (company isn't), with all its fields and states.
    expect(await held()).toEqual(await ids());
    expect(await held(plain.pipelineId)).toBeUndefined();

    // rating removed, then made again: another field, which the version doesn't hold.
    const withoutRating = APP.replace(/^ {6}rating: .*$/m, "").replace("[comments, rating]", "[comments]");
    await agent.put(`/api/apps/${appId}`).send({ source: withoutRating, bindings }).expect(200);
    await agent.put(`/api/apps/${appId}`).send({ source: APP, bindings }).expect(200);
    await agent.put(`${page()}/stage`).send({ to: "favorite" }).expect(200);
    const refused = await agent.post(`/api/apps/${appId}/actions/job/0`).send({ key: url }).expect(409);
    expect((refused.body as { message: string }).message).toBe(
      'the field "rating" of job was removed and made again after this version of the pipeline was saved: save the pipeline again',
    );
    expect(await db.client.run.count()).toBe(0);

    // Saved again, it holds the ones there are now, and starts.
    await agent.post(`/api/pipelines/${submit.pipelineId}/versions`).send(inItsApp(submit, SUBMIT.replace("Apply to", "Apply now to"))).expect(201);
    expect(await held()).toEqual(await ids());
    await agent.post(`/api/apps/${appId}/actions/job/0`).send({ key: url }).expect(202);
  });

  it("adds, edits and deletes entities of a type of mine; never one pipelines write", async () => {
    const added = (
      await agent
        .post(`/api/apps/${appId}/pages/company`)
        .send({ values: { name: "Acme", email: "JOBS@acme.test" } })
        .expect(201)
    ).body as AppEntityView;
    expect(added.row).toMatchObject({ key: "Acme", value: { name: "Acme", email: "jobs@acme.test" } });
    await agent
      .post(`/api/apps/${appId}/pages/company`)
      .send({ values: { name: "Acme" } })
      .expect(409);
    await agent
      .post(`/api/apps/${appId}/pages/company`)
      .send({ values: { email: "a@b.test" } })
      .expect(400);
    const edited = (
      await agent
        .put(`/api/apps/${appId}/pages/company/Acme/values`)
        .send({ values: { email: "hr@acme.test" } })
        .expect(200)
    ).body as AppEntityView;
    expect(edited.row.value).toEqual({ name: "Acme", email: "hr@acme.test" });
    await agent
      .put(`/api/apps/${appId}/pages/company/Acme/values`)
      .send({ values: { name: "Other" } })
      .expect(400);
    await agent.delete(`/api/apps/${appId}/pages/company/Acme`).expect(204);
    await agent.get(`/api/apps/${appId}/pages/company/Acme`).expect(404);

    await agent
      .post(`/api/apps/${appId}/pages/job`)
      .send({ values: { url: "https://jobs.test/2", title: "x" } })
      .expect(409);
    await agent.delete(page()).expect(409);
  });

  // M45-I1, the user's half: a type pipelines write, added by hand too; what I set stays over what they write
  it("adds, edits, resets and deletes entities of a type pipelines write too, when its list adds by hand", async () => {
    const tasks = (
      await agent
        .post("/api/apps")
        .send({
          source: `
title: Tasks
types:
  task:
    key: title
    fields:
      title: { type: text, required: true }
      due: { type: date }
      tag: { type: enum, values: [home, work] }
pages:
  - list: task
    add: true
  - form: task
    fields: [due, tag]
`,
        })
        .expect(201)
    ).body as AppDetailView;
    const at = `/api/apps/${tasks.appId}/pages/task`;
    const added = (await agent.post(at).send({ values: { title: "Renew the passport", due: "2026-12-01" } }).expect(201)).body as AppEntityView;
    expect(added.row.value).toEqual({ title: "Renew the passport", due: "2026-12-01" });
    expect(added.page.remove).toBe(true);

    // A pipeline writes the same task: its tag and due date; my due date stays over its.
    await updateRow(db.client, {
      where: await itemKey(db.client, tasks.appId, "task", "Renew the passport"),
      data: { value: { title: "Renew the passport", due: "2026-12-15", tag: "home" } },
    });
    const task = `${at}/${encodeURIComponent("Renew the passport")}`;
    const read = (await agent.get(task).expect(200)).body as AppEntityView;
    expect(read.row.value).toEqual({ title: "Renew the passport", due: "2026-12-01", tag: "home" });
    expect(read.written).toEqual({ due: "2026-12-15" });

    // A field pipelines write, set on the form; then due reset to the pipeline's.
    const edited = (await agent.put(`${task}/values`).send({ values: { tag: "work" } }).expect(200)).body as AppEntityView;
    expect(edited.row.value).toMatchObject({ due: "2026-12-01", tag: "work" });
    expect(edited.written).toEqual({ due: "2026-12-15", tag: "home" });
    const reset = (await agent.put(`${task}/values`).send({ values: { due: null } }).expect(200)).body as AppEntityView;
    expect(reset.row.value).toMatchObject({ due: "2026-12-15", tag: "work" });
    expect(reset.written).toEqual({ tag: "home" });

    // The key isn't on the form; a title missing can't be added.
    await agent.put(`${task}/values`).send({ values: { title: "Other" } }).expect(400);
    await agent.post(at).send({ values: { due: "2026-12-01" } }).expect(400);
    await agent.delete(task).expect(204);
    await agent.get(task).expect(404);
  });

  // M48: a key Storm makes: a task added without one, its title renamed
  it("makes the key of a type whose key is auto; the title can change", async () => {
    const tasks = (
      await agent
        .post("/api/apps")
        .send({
          source: `
title: Todo
types:
  task:
    key: id
    titleField: title
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
pages:
  - list: task
    add: true
  - form: task
    fields: [title]
`,
        })
        .expect(201)
    ).body as AppDetailView;
    const at = `/api/apps/${tasks.appId}/pages/task`;
    const list = (await agent.get(at).expect(200)).body as { page: { create: { field: string }[] } };
    expect(list.page.create.map((f) => f.field)).toEqual(["title"]);
    const added = (await agent.post(at).send({ values: { title: "Renew the passport" } }).expect(201)).body as AppEntityView;
    expect(added.row.key).toMatch(/^[a-z0-9]{12}$/);
    const renamed = (await agent.put(`${at}/${added.row.key}/values`).send({ values: { title: "Renew the passport and the ID" } }).expect(200)).body as AppEntityView;
    expect(renamed.row).toMatchObject({ key: added.row.key, value: { id: added.row.key, title: "Renew the passport and the ID" } });
    await agent.post(at).send({ values: { id: "mine", title: "x" } }).expect(400);
  });
});
