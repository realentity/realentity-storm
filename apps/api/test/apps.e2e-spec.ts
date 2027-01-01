import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import {
  type AppCheckView,
  type AppPreviewView,
  type AppDetailView,
  type AppSaveRefusal,
  type AppSummaryView,
  type DraftTypeView,
  type EntityListView,
  type PipelineDetailView,
} from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { createRows, saveRow, typeIdOf } from "./support/type-ids";
import { inApp } from "./support/in-app";

const APP = `
title: Job Search
icon: briefcase
types:
  job:
    key: url
    titleField: position
    fields:
      url: { type: url, required: true }
      position: { type: text, required: true }
      company: { type: text }
      salary: { type: money, currency: currency }
      currency: { type: text }
      favorite: { type: yesno, mine: true }
`;

const DISCOVERY = `
title: Job discovery
app: job_search
policy: { allowedDomains: [jobs.example.com] }
steps:
  - id: feed
    type: http.fetch
    with: { url: "https://jobs.example.com/feed" }
  - id: save
    type: data.save
    with: { items: "{{feed.items}}", type: job, fields: [salary] }
  - id: best
    type: data.read
    with: { type: job, sort: -salary, limit: 3 }
  - id: tell
    type: notify.telegram
    forEach: "{{best.items}}"
    with: { text: "{{item.position}}: {{item.salary}} {{item.currency}}" }
`;

// M30: Apps and data types
describe("apps", () => {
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

  const createApp = async (source = APP) => (await agent.post("/api/apps").send({ source }).expect(201)).body as AppDetailView;

  it("keeps an App's versions, says what changed, and lists its types and pipelines", async () => {
    const app = await createApp();
    expect(app).toMatchObject({ name: "Job Search", icon: "briefcase", version: 1, types: [{ name: "job", entities: 0 }], pipelines: [] });
    // M74-T2c1: with the acronym it was given, written in after its title.
    expect(app.source).toBe(APP.replace("title: Job Search\n", "title: Job Search\nacronym: job_search\n"));

    await agent.post("/api/pipelines").send(inApp(DISCOVERY)).expect(201);
    const next = (
      await agent
        .put(`/api/apps/${app.appId}`)
        .send({ source: APP.replace("company: { type: text }", "company: { type: text }\n      remote: { type: yesno }") })
        .expect(200)
    ).body as AppDetailView;
    expect(next.version).toBe(2);
    expect(next.versions.map((v) => [v.version, v.changeSummary])).toEqual([
      [2, "job.remote added (yesno)"],
      [1, null],
    ]);
    expect(next.pipelines).toEqual([expect.objectContaining({ name: "Job discovery", enabled: false })]);

    await agent
      .put(`/api/apps/${app.appId}`)
      .send({ source: APP.replace("company: { type: text }", "company: { type: text }\n      remote: { type: yesno }") })
      .expect(422);
    // M74-T2c1: a title may repeat (another acronym is made); an acronym taken may not.
    const twin = (await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView;
    expect(twin.acronym).toBe("job_search_2");
    await agent.post("/api/apps").send({ source: APP.replace("title: Job Search\n", "title: Job Search\nacronym: job_search\n") }).expect(409);
    await agent.delete(`/api/apps/${twin.appId}`).expect(204);
    const invalid = await agent
      .post("/api/apps")
      .send({ source: "title: Bad\ntypes:\n  job: { key: id, fields: { url: { type: url } } }" })
      .expect(400);
    expect((invalid.body as AppSaveRefusal).errors).toEqual([{ path: "types.job.key", message: '"id" is not one of the fields', line: 3 }]);
  });

  // Row 54: the category, the group it is shown in: in the list as the App has it (trimmed), a change of it a version
  // of its own, said as one, changing no data; Storm's own have none
  it("lists an App's category, and a change of it is a version that says so", async () => {
    const app = await createApp();
    expect(app.category).toBeNull();
    const source = app.source.replace("icon: briefcase\n", 'category: " Work "\nicon: briefcase\n');
    const next = (await agent.put(`/api/apps/${app.appId}`).send({ source }).expect(200)).body as AppDetailView;
    expect([next.version, next.category, next.versions[0].changeSummary]).toEqual([2, "Work", "category: none → Work"]);
    const listed = (await agent.get("/api/apps").expect(200)).body as AppSummaryView[];
    expect(listed.find((a) => a.appId === app.appId)?.category).toBe("Work");
    expect(listed.filter((a) => a.system !== null).map((a) => a.category)).toEqual(listed.filter((a) => a.system !== null).map(() => null));
    const refused = (await agent.put(`/api/apps/${app.appId}`).send({ source: source.replace('" Work "', "x".repeat(41)) }).expect(400)).body as AppSaveRefusal;
    expect(refused.errors[0]).toMatchObject({ path: "category" });
  });

  // M74-T4b2: a type's, a field's and a state's keys are acronyms (snake_case); the editor says so, at the line.
  it("refuses a type, a field or a state not in snake_case, saying so where it is; a new version too", async () => {
    const refused = async (source: string) => ((await agent.post("/api/apps").send({ source }).expect(400)).body as AppSaveRefusal).errors;
    expect(await refused("title: Bad\ntypes:\n  JobOffer: { key: url, fields: { url: { type: url } } }")).toEqual([
      { path: "types.JobOffer", message: 'a type name, e.g. "job" or "job_offer": snake_case', line: 3 },
    ]);
    expect(await refused("title: Bad\ntypes:\n  job:\n    key: url\n    fields:\n      url: { type: url }\n      postedAt: { type: date }\n")).toEqual([
      { path: "types.job.fields.postedAt", message: 'a field name, e.g. "salary" or "company.name": snake_case', line: 7 },
    ]);
    const states = await refused(
      "title: Bad\ntypes:\n  job:\n    key: url\n    stages: { field: status, initial: new, states: [new, In review], moves: [{ from: new, to: [In review] }] }\n    fields:\n      url: { type: url }\n",
    );
    expect(states).toEqual(expect.arrayContaining([expect.objectContaining({ path: "types.job.stages.states.1", message: 'a state, e.g. "in_review": snake_case' })]));

    // An App saved before keeps none: its next version is refused the same.
    const { appId } = (await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView;
    const next = await agent.put(`/api/apps/${appId}`).send({ source: APP.replace("  job:", "  Job:") }).expect(400);
    expect((next.body as AppSaveRefusal).errors).toEqual(expect.arrayContaining([expect.objectContaining({ path: "types.Job", message: expect.stringContaining("snake_case") as unknown })]));
  });

  // M72-T6: these had no line in the comparison: refused in the designer as no change.
  it("saves a change of a type's moves, of its mine or of the fields' order alone, and says it", async () => {
    const withLine = (source: string, line: string) => source.replace("    titleField: position\n", `    titleField: position\n    ${line}\n`);
    const staged = (moves: string) => withLine(APP, `stages: { field: status, initial: new, states: [new, applied], moves: [${moves}] }`);
    const app = await createApp(staged("{ from: new, to: [applied] }"));
    const save = async (source: string) =>
      ((await agent.put(`/api/apps/${app.appId}`).send({ source }).expect(200)).body as AppDetailView).versions[0].changeSummary;
    const back = staged("{ from: new, to: [applied] }, { from: applied, to: [new] }");
    expect(await save(back)).toBe("job moves between stages changed");
    const mine = withLine(back, "mine: true");
    expect(await save(mine)).toBe("job mine: false → true");
    const company = "      company: { type: text }\n";
    const reordered = mine.replace(company, "").replace("      favorite:", `${company}      favorite:`);
    expect(await save(reordered)).toBe("job: fields in another order");
    // A comment changes nothing.
    await agent.put(`/api/apps/${app.appId}`).send({ source: `# Jobs\n${reordered}` }).expect(422);
  });

  // M72-T7e
  it("a save the data doesn't allow is refused; one that breaks a pipeline is refused for that first", async () => {
    const app = await createApp();
    const url = "https://jobs.example.com/1";
    await saveRow(db.client, app.appId, "job", { key: url, value: { url, position: "Dev", company: "Acme" } });
    const save = async (source: string) => (await agent.put(`/api/apps/${app.appId}`).send({ source }).expect(409)).body as AppSaveRefusal;

    const refused = await save(APP.replace("      company: { type: text }\n", ""));
    expect(refused).toEqual({
      message: 'The data saved in "Job Search" doesn\'t allow this change',
      errors: [{ path: "job.company", message: "can't be removed: 1 item has a value" }],
    });

    await agent.post("/api/pipelines").send(inApp(DISCOVERY)).expect(201);
    const breaking = await save(APP.replaceAll("job:", "offer:").replaceAll("type: job", "type: offer"));
    expect(breaking.pipelines?.map((p) => p.name)).toEqual(["Job discovery"]);
    expect(await db.client.appVersion.count({ where: { appId: app.appId } })).toBe(1);
  });

  it("compiles pipelines against their App: an unknown App, type or field is refused", async () => {
    await agent.post("/api/pipelines").send(inApp(DISCOVERY)).expect(400);
    await createApp();
    const wrong = await agent
      .post("/api/pipelines")
      .send(inApp(DISCOVERY.replace("{{item.salary}}", "{{item.salery}}")))
      .expect(400);
    expect((wrong.body as { errors: { message: string }[] }).errors[0]?.message).toContain('the item has no field "salery"');
    const created = (await agent.post("/api/pipelines").send(inApp(DISCOVERY)).expect(201)).body as PipelineDetailView;
    expect(created.current?.definition.app).toBe("job_search");
  });

  // M30-I2
  it("refuses a version that would break one of its pipelines, naming it", async () => {
    const app = await createApp();
    const pipeline = (await agent.post("/api/pipelines").send(inApp(DISCOVERY)).expect(201)).body as PipelineDetailView;

    const refused = await agent
      .put(`/api/apps/${app.appId}`)
      .send({ source: APP.replace("      salary: { type: money, currency: currency }\n", "") })
      .expect(409);
    const body = refused.body as AppSaveRefusal;
    expect(body.message).toBe('It would break "Job discovery": change it first, or keep what they use');
    expect(body.pipelines).toEqual([
      {
        pipelineId: pipeline.pipelineId,
        name: "Job discovery",
        errors: expect.arrayContaining([
          expect.objectContaining({
            path: "steps[1].with.fields[0]",
            message: expect.stringContaining('job has no field "salary"') as unknown,
          }),
        ]) as unknown,
      },
    ]);
    expect(((await agent.get(`/api/apps/${app.appId}`).expect(200)).body as AppDetailView).version).toBe(1);
    // M39: a rename is no break: the pipeline keeps the App by id (it was refused before).
    const renamed = (
      await agent
        .put(`/api/apps/${app.appId}`)
        .send({ source: APP.replace("title: Job Search", "title: Jobs") })
        .expect(200)
    ).body as AppDetailView;
    expect(renamed).toMatchObject({ name: "Jobs", version: 2, pipelines: [expect.objectContaining({ pipelineId: pipeline.pipelineId })] });
    // The pipelines list and the pipeline say its App, under the name it has now.
    const listed = ((await agent.get("/api/pipelines").expect(200)).body as PipelineDetailView[]).find(
      (p) => p.pipelineId === pipeline.pipelineId,
    );
    expect(listed?.app).toEqual({ appId: app.appId, name: "Jobs", acronym: "job_search" });
    expect(((await agent.get(`/api/pipelines/${pipeline.pipelineId}`).expect(200)).body as PipelineDetailView).app).toEqual({
      appId: app.appId,
      name: "Jobs",
      acronym: "job_search",
    });
    // M77-T3c1: one in a small App of its own: that App, titled as it.
    const alone = (
      await agent
        .post("/api/pipelines")
        .send(inApp("title: Alone\nsteps:\n  - id: tell\n    type: notify.telegram\n    with: { text: Hi }\n"))
        .expect(201)
    ).body as PipelineDetailView;
    expect(alone.app).toMatchObject({ name: "Alone", acronym: "alone" });
  });

  // M35-I1: a draft checked while it is edited, nothing saved
  it("checks a draft: its problems at their lines, the pipelines it would break, what it changes", async () => {
    const app = await createApp();
    const pipeline = (await agent.post("/api/pipelines").send(inApp(DISCOVERY)).expect(201)).body as PipelineDetailView;
    const check = async (source: string, appId?: string) =>
      (
        await agent
          .post("/api/apps/check")
          .send(appId ? { source, appId } : { source })
          .expect(201)
      ).body as AppCheckView;

    // Not YAML: its line.
    const broken = await check("title: Bills\ntypes:\n  bill: { key: id\n");
    expect(broken.ok).toBe(false);
    expect(broken.errors[0]).toMatchObject({ path: "" });
    expect(broken.errors[0].line).toBeGreaterThanOrEqual(3);

    // Not a valid App: the path, and the line it is on (APP starts with an empty line).
    const invalid = await check(APP.replace("currency: currency }", "currency: price }"), app.appId);
    expect(invalid.errors).toEqual([expect.objectContaining({ path: "types.job.fields.salary.currency", line: 12 })]);
    expect(invalid.pipelines).toEqual([]);

    // Valid, but it would break the pipeline: as Save would refuse it.
    const breaking = await check(APP.replace("      salary: { type: money, currency: currency }\n", ""), app.appId);
    expect(breaking.ok).toBe(false);
    expect(breaking.errors).toEqual([]);
    expect(breaking.pipelines).toEqual([
      expect.objectContaining({
        pipelineId: pipeline.pipelineId,
        errors: expect.arrayContaining([expect.objectContaining({ path: "steps[1].with.fields[0]" })]) as unknown,
      }),
    ]);
    await agent
      .put(`/api/apps/${app.appId}`)
      .send({ source: APP.replace("      salary: { type: money, currency: currency }\n", "") })
      .expect(409);

    // Fine: what it changes; nothing saved.
    const fine = await check(
      APP.replace("      company: { type: text }\n", "      company: { type: text }\n      city: { type: text }\n"),
      app.appId,
    );
    expect(fine).toMatchObject({ ok: true, errors: [], pipelines: [] });
    expect(fine.changes.join("\n")).toContain("city");
    expect(((await agent.get(`/api/apps/${app.appId}`).expect(200)).body as AppDetailView).version).toBe(1);

    // A new App: no changes to list; another user's App is not found.
    expect(await check(APP.replace("Job Search", "Job Hunt"))).toMatchObject({ ok: true, changes: [] });
    await agent.post("/api/apps/check").send({ source: APP, appId: "00000000-0000-4000-8000-000000000000" }).expect(404);
  });

  // M37-T2: a draft's page with the App's entities, or a sample without them; nothing saved
  it("previews a draft App's page with its entities, or with a sample", async () => {
    const app = await createApp();
    await createRows(db.client, {
      data: [
        {
          appId: app.appId,
          typeId: await typeIdOf(db.client, app.appId, "job"),
          key: "https://jobs.example.com/1",
          value: { url: "https://jobs.example.com/1", position: "Dev", salary: 10 },
        },
        {
          appId: app.appId,
          typeId: await typeIdOf(db.client, app.appId, "job"),
          key: "https://jobs.example.com/2",
          value: { url: "https://jobs.example.com/2", position: "QA", salary: 30 },
        },
        {
          appId: app.appId,
          typeId: await typeIdOf(db.client, app.appId, "job"),
          key: "https://jobs.example.com/3",
          value: { url: "https://jobs.example.com/3", position: "Old" },
          removedAt: new Date(),
        },
      ],
    });
    const preview = async (source: string, appId?: string, type = "job") =>
      (
        await agent
          .post("/api/apps/preview")
          .send({ source, type, ...(appId ? { appId } : {}) })
          .expect(200)
      ).body as AppPreviewView;

    // The draft's page, not the saved one: sorted by salary, the columns it names; the removed one left out.
    const draft = `${APP}pages:\n  - list: job\n    columns: [position, salary]\n    sort: -salary\n`;
    const shown = await preview(draft, app.appId);
    expect(shown.sample).toBe(false);
    expect(shown.list.page.columns.map((c) => c.field)).toEqual(["position", "salary"]);
    expect(shown.list.rows.map((r) => r.value.position)).toEqual(["QA", "Dev"]);
    expect(shown.view).toMatchObject({ row: { key: "https://jobs.example.com/2" } });
    expect(shown.list.version).toBe(2);

    // A new App, or a type with no entities: made-up rows of each field's kind.
    const sample = await preview(draft.replace("Job Search", "Job Hunt"));
    expect(sample.sample).toBe(true);
    expect(sample.list.rows.length).toBeGreaterThan(1);
    expect(typeof sample.list.rows[0].value.salary).toBe("number");
    expect(sample.list.rows[0].value.currency).toBe("EUR");

    await agent.post("/api/apps/preview").send({ source: draft, type: "nope" }).expect(404);
    await agent.post("/api/apps/preview").send({ source: "title: x\ntypes: { book: { fields: {} } }\n", type: "job" }).expect(400);
    await agent.post("/api/apps/preview").send({ source: draft, type: "job", appId: "00000000-0000-4000-8000-000000000000" }).expect(404);
    expect(await db.client.appVersion.count({ where: { appId: app.appId } })).toBe(1);
  });

  it("lists a type's entities, the removed ones apart", async () => {
    const app = await createApp();
    await createRows(db.client, {
      data: [
        {
          appId: app.appId,
          typeId: await typeIdOf(db.client, app.appId, "job"),
          key: "https://jobs.example.com/1",
          value: { url: "https://jobs.example.com/1", position: "Dev" },
          mine: { favorite: true },
        },
        {
          appId: app.appId,
          typeId: await typeIdOf(db.client, app.appId, "job"),
          key: "https://jobs.example.com/2",
          value: { url: "https://jobs.example.com/2", position: "QA" },
          removedAt: new Date(),
        },
      ],
    });
    const list = (await agent.get(`/api/apps/${app.appId}/types/job/entities`).expect(200)).body as EntityListView;
    expect(list).toMatchObject({
      app: "Job Search",
      type: "job",
      total: 1,
      entities: [{ key: "https://jobs.example.com/1", mine: { favorite: true } }],
    });
    expect(((await agent.get(`/api/apps/${app.appId}/types/job/entities?removed=true`).expect(200)).body as EntityListView).total).toBe(1);
    await agent.get(`/api/apps/${app.appId}/types/nope/entities`).expect(404);
    expect(((await agent.get("/api/apps").expect(200)).body as AppSummaryView[])[0]?.types).toEqual([{ name: "job", entities: 1 }]);
  });

  // M34-T4, M74-T4b2: what the data gives that the type doesn't name is proposed as a field, only under a key that is an
  // acronym: one of another shape would never fill it (data.save matches keys exactly)
  it("proposes a field the data has under an acronym, never one of another shape, and adds it so", async () => {
    const app = (await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView;
    const typeId = await typeIdOf(db.client, app.appId, "job");
    await createRows(db.client, {
      data: ["1", "2"].map((n) => ({ appId: app.appId, typeId, key: `https://jobs.example.com/${n}`, value: { url: `https://jobs.example.com/${n}`, position: "Dev", company_size: 40 + Number(n), headCount: 7 } })),
    });
    const drift = (await agent.get(`/api/apps/${app.appId}/drift`).expect(200)).body as { type: string; field: string; count: number }[];
    expect(drift).toEqual([expect.objectContaining({ type: "job", field: "company_size", count: 2 })]);
    const added = (await agent.post(`/api/apps/${app.appId}/drift`).send({ type: "job", field: "company_size" }).expect(201)).body as AppDetailView;
    expect(added.definition.types.job.fields.company_size).toMatchObject({ type: "number" });
    await agent.post(`/api/apps/${app.appId}/drift`).send({ type: "job", field: "companySize" }).expect(400);
  });

  // M30-T7
  it("drafts a type from what a run's step gave", async () => {
    const pipeline = (
      await agent
        .post("/api/pipelines")
        .send(inApp("title: Feed\nsteps:\n  - { id: tell, type: notify.telegram, with: { text: hi } }"))
        .expect(201)
    ).body as PipelineDetailView;
    const run = await db.client.run.create({
      data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, status: "DONE", trigger: "manual", dryRun: true },
    });
    await db.client.step.create({
      data: {
        runId: run.runId,
        stepKey: "feed",
        type: "http.fetch",
        status: "DONE",
        output: {
          status: 200,
          items: [1, 2, 3].map((n) => ({ link: `https://jobs.example.com/${n}`, title: `job ${n}`, posted: `2026-11-0${n}` })),
        },
      },
    });
    const draft = (await agent.post("/api/apps/draft-type").send({ runId: run.runId, stepKey: "feed" }).expect(201)).body as DraftTypeView;
    expect(draft.samples).toBe(3);
    expect(draft.type.key).toBe("link");
    expect(draft.source).toBe(
      [
        "Item:",
        "  key: link",
        "  titleField: title",
        "  fields:",
        "    link:",
        "      type: url",
        "      required: true",
        "    title:",
        "      type: text",
        "      required: true",
        "    posted:",
        "      type: date",
        "      required: true",
        "",
      ].join("\n"),
    );
    // M75-T5: where each field is in an item.
    expect(draft.paths).toEqual({ link: "link", title: "title", posted: "posted" });
    await agent.post("/api/apps/draft-type").send({ runId: run.runId, stepKey: "nope" }).expect(404);
  });

  // M35-T4
  it("drafts a type from a pasted sample: a list, an object holding one, or one item", async () => {
    const items = [
      { id: "a", name: "WD Purple 8TB", price: "399", currency: "BGN", url: "https://shop.example.org/a" },
      { id: "b", name: "Seagate SkyHawk 8TB", price: 419.5, currency: "BGN", url: "https://shop.example.org/b" },
    ];
    const draft = async (sample: unknown) =>
      (await agent.post("/api/apps/draft-type/sample").send({ sample }).expect(201)).body as DraftTypeView;

    const fromList = await draft(items);
    expect(fromList.samples).toBe(2);
    expect(fromList.type.key).toBe("id");
    expect(fromList.type.fields.price).toMatchObject({ type: "money", currency: "currency" });
    expect(fromList.type.fields.url.type).toBe("url");
    expect(fromList.examples?.name).toEqual(["WD Purple 8TB", "Seagate SkyHawk 8TB"]);

    expect((await draft({ total: 2, results: items })).samples).toBe(2);
    // M75-T5: each field's path, by the keys as they came.
    const nested = [1, 2].map((n) => ({ billId: `b-${n}`, issuer: { legalName: `Acme ${n}` }, dueDate: `2026-12-0${n}` }));
    expect((await draft(nested)).paths).toEqual({ bill_id: "billId", "issuer.legal_name": "issuer.legalName", due_date: "dueDate" });
    expect((await draft(items[0])).samples).toBe(1);
    await agent.post("/api/apps/draft-type/sample").send({ sample: "just text" }).expect(422);
  });
});
