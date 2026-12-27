import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type BundleCheckView, type BundleExportView, type PipelineDetailView, type ReferenceConflictView } from "@realentity/storm-shared";
import type request from "supertest";
import { PipelinesService } from "../src/pipelines/pipelines.service";
import { createTestApp, type TestApp } from "./support/test-app";

const APP = `# my disks, from shops
title: Disks
icon: cpu
types:
  disk:
    key: id                # one per shop's product id
    fields:
      id: { type: text, required: true }
      name: { type: text, required: true }
      price: { type: money, currency: currency }
      currency: { type: text }
`;

const SAVE = `title: Disk prices
app: disks
steps:
  - id: save
    type: data.save
    with:
      type: disk
      items:
        - { id: a, name: "WD Purple 8TB", price: 399, currency: BGN }
`;

const READ = `title: Cheapest disks
app: disks
steps:
  - id: read
    type: data.read
    with: { type: disk, sort: price, limit: 3 }
`;

// M35-T5: Apps and pipelines in and out as YAML files
describe("bundles", () => {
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

  const file = (...parts: string[]) => parts.join("---\n");
  const check = async (text: string) => (await agent.post("/api/bundles/check").send({ text }).expect(201)).body as BundleCheckView;

  // M35-I2
  it("imports an App with its pipelines from one file, App first; exported back the same", async () => {
    const text = file(APP, SAVE, READ);
    const preview = await check(text);
    expect(preview).toMatchObject({ ok: true, errors: [], broken: [] });
    expect(preview.items.map((i) => [i.kind, i.name, i.action])).toEqual([
      ["app", "Disks", "create"],
      ["pipeline", "Disk prices", "create"],
      ["pipeline", "Cheapest disks", "create"],
    ]);
    expect(await db.client.app.count({ where: { kind: "USER" } })).toBe(0);

    const saved = (await agent.post("/api/bundles").send({ text }).expect(201)).body as BundleCheckView;
    const appId = saved.items[0].id!;
    const app = (await agent.get(`/api/apps/${appId}`).expect(200)).body as AppDetailView;
    // M74-T2c1: with its acronym, written in after its title.
    expect(app.source).toBe(APP.replace("title: Disks\n", "title: Disks\nacronym: disks\n"));
    expect(app.pipelines.map((p) => p.name).sort()).toEqual(["Cheapest disks", "Disk prices"]);

    // Exported as one file, the App with its pipelines in it; imported again, nothing changes.
    const exported = (await agent.get(`/api/bundles/apps/${appId}`).expect(200)).body as BundleExportView;
    expect(exported.filename).toBe("disks.yaml");
    expect(exported.text).toContain("app:\n  title: Disks\n  acronym: disks\n");
    // M74-T2c2: keyed by its acronym.
    expect(exported.text).toContain("pipelines:\n  cheapest_disks:\n    title: Cheapest disks\n");
    expect((await check(exported.text)).items.map((i) => i.action)).toEqual(["same", "same", "same"]);

    // M72-T6: a type's description alone is a change too.
    const described = await check(file(APP.replace("  disk:\n", "  disk:\n    description: A disk on sale\n"), SAVE, READ));
    expect(described.items.map((i) => i.action)).toEqual(["update", "same", "same"]);
    expect(described.items[0].changes).toEqual(["disk description: none → A disk on sale"]);

    // A changed file: the App's next version and the one pipeline that changed, with what changes.
    const changed = await check(
      file(
        APP.replace("      currency: { type: text }\n", "      currency: { type: text }\n      shop: { type: text }\n"),
        SAVE.replace("limit", "limit"),
        READ.replace("limit: 3", "limit: 5"),
      ),
    );
    expect(changed.items.map((i) => [i.name, i.action])).toEqual([
      ["Disks", "update"],
      ["Disk prices", "same"],
      ["Cheapest disks", "update"],
    ]);
    expect(changed.items[0].changes.join("\n")).toContain("shop");
    expect(changed.items[2].changes.length).toBeGreaterThan(0);
    await agent
      .post("/api/bundles")
      .send({
        mode: "update",
        text: file(
          APP.replace("      currency: { type: text }\n", "      currency: { type: text }\n      shop: { type: text }\n"),
          READ.replace("limit: 3", "limit: 5"),
        ),
      })
      .expect(201);
    expect(((await agent.get(`/api/apps/${appId}`).expect(200)).body as AppDetailView).version).toBe(2);

    const pipeline = (await db.client.pipeline.findFirstOrThrow({ where: { name: "Cheapest disks" } })).pipelineId;
    const one = (await agent.get(`/api/bundles/pipelines/${pipeline}`).expect(200)).body as BundleExportView;
    expect(one.filename).toBe("cheapest-disks.yaml");
    expect(one.text).toContain("limit: 5");
  });

  it("saves nothing when any part has a problem, each said where it is", async () => {
    const broken = file(APP, SAVE.replace("type: disk\n", "type: drive\n"), READ);
    const preview = await check(broken);
    expect(preview.ok).toBe(false);
    const save = preview.items.find((i) => i.name === "Disk prices")!;
    expect(save.errors[0].message).toContain("drive");
    expect(save.errors[0].line).toBe(APP.split("\n").length + 1);
    const refused = await agent.post("/api/bundles").send({ text: broken }).expect(400);
    expect((refused.body as BundleCheckView).items).toHaveLength(3);
    expect(await db.client.app.count({ where: { kind: "USER" } })).toBe(0);
    expect(await db.client.pipeline.count()).toBe(0);

    // An App with a problem: on its line in the file; its pipelines say so.
    const badApp = await check(file(APP.replace("currency: currency }", "currency: nope }"), READ));
    expect(badApp.items[0].errors).toEqual([expect.objectContaining({ path: "types.disk.fields.price.currency", line: 10 })]);
    expect(badApp.items[1].errors.map((e) => e.message)).toContain("Its App in this file has problems");

    // M77-T3c1: a pipeline of no App, on its line; nothing saved.
    const loose = "title: Loose\nsteps:\n  - id: tell\n    type: notify.telegram\n    with: { text: Hi }\n";
    const noApp = await check(file(APP, loose));
    expect(noApp.ok).toBe(false);
    expect(noApp.items[1].errors).toEqual([expect.objectContaining({ path: "app", line: APP.split("\n").length + 1 })]);
    expect(noApp.items[1].errors[0].message).toContain("say which App it is in");
    await agent.post("/api/bundles").send({ text: file(APP, loose) }).expect(400);
    expect(await db.client.pipeline.count()).toBe(0);

    // Neither an App nor a pipeline; two Apps.
    expect((await check("just: a map\n")).errors[0].message).toContain("neither");
    expect((await check(file(APP, APP))).errors[0].message).toContain("One App a file");
  });

  it("refuses an App that would break one of the user's pipelines the file leaves out, and imports a pipeline alone", async () => {
    await agent
      .post("/api/bundles")
      .send({ text: file(APP, SAVE) })
      .expect(201);
    const preview = await check(APP.replace("  disk:", "  drive:"));
    expect(preview.ok).toBe(false);
    expect(preview.broken.map((p) => p.name)).toEqual(["Disk prices"]);

    // A pipeline alone, against the App there is.
    const alone = await check(READ);
    expect(alone).toMatchObject({ ok: true });
    expect(alone.items.map((i) => [i.kind, i.action])).toEqual([["pipeline", "create"]]);
    const saved = (await agent.post("/api/bundles").send({ text: READ }).expect(201)).body as BundleCheckView;
    const pipeline = (await agent.get(`/api/pipelines/${saved.items[0].id}`).expect(200)).body as PipelineDetailView;
    expect(pipeline.name).toBe("Cheapest disks");
  });

  const WITH_BUTTON = `${APP}pages:
  - list: disk
    actions:
      - { label: Fetch, run: disk_prices }
`;
  const rename = async (name: string, to: string) => {
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { name } });
    await agent
      .post(`/api/pipelines/${pipelineId}/versions`)
      .send({ source: SAVE.replace(`title: ${name}`, `title: ${to}`) })
      .expect(201);
    return pipelineId;
  };
  const pressFetch = async (appId: string) => (await agent.post(`/api/apps/${appId}/actions/disk/0`).send({}).expect(202)).body as { pipelineId: string };

  it("a button of an imported App starts its pipeline after the pipeline is renamed", async () => {
    const saved = (await agent.post("/api/bundles").send({ text: file(WITH_BUTTON, SAVE) }).expect(201)).body as BundleCheckView;
    const pipelineId = await rename("Disk prices", "Disk prices daily");
    expect((await pressFetch(saved.items[0].id!)).pipelineId).toBe(pipelineId);
  });

  // M72-T10 (references by id): nothing binds itself later
  it("a button bound to none stays so, whatever is saved with its name, until the user chooses it", async () => {
    const saved = (await agent.post("/api/bundles").send({ text: file(WITH_BUTTON, SAVE) }).expect(201)).body as BundleCheckView;
    const appId = saved.items[0].id!;
    await db.client.appVersion.updateMany({ data: { refs: { pipelines: {} } } });
    const pipelineId = await rename("Disk prices", "Disk prices daily");
    await rename("Disk prices daily", "Disk prices");
    const pressed = await agent.post(`/api/apps/${appId}/actions/disk/0`).send({}).expect(404);
    expect((pressed.body as { message: string }).message).toBe('No pipeline is chosen for "disk_prices": choose it in the App');

    // Saved again, the App asks; chosen, the button starts it.
    const asked = (await agent.put(`/api/apps/${appId}`).send({ source: WITH_BUTTON }).expect(409)).body as ReferenceConflictView;
    expect(asked.questions).toEqual([{ reference: "pipeline", text: "disk_prices", held: null, match: { id: pipelineId, name: "Disk prices" } }]);
    await agent.put(`/api/apps/${appId}`).send({ source: WITH_BUTTON, bindings: { pipelines: { disk_prices: pipelineId } } }).expect(200);
    expect((await pressFetch(appId)).pipelineId).toBe(pipelineId);
  });

  it("a pipeline holds by id the one it follows, saved after it in the file", async () => {
    const after = `title: After the prices
app: disks
trigger: { on: run.finished, pipeline: disk_prices }
steps:
  - id: read
    type: data.read
    with: { type: disk, limit: 3 }
`;
    await agent.post("/api/bundles").send({ text: file(APP, after, SAVE) }).expect(201);
    const follower = await db.client.pipeline.findFirstOrThrow({ where: { name: "After the prices" } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: follower.currentVersionId! } });
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { name: "Disk prices" } });
    expect((version.definition as { refs?: { pipelines: Record<string, string> } }).refs?.pipelines).toEqual({ disk_prices: pipelineId });
  });

  it("asks what to do with a file that is here already: its next version, or a copy with what refers to it following", async () => {
    const text = file(WITH_BUTTON, SAVE);
    await agent.post("/api/bundles").send({ text }).expect(201);
    const changed = file(WITH_BUTTON, SAVE.replace("price: 399", "price: 349"));

    const refused = await agent.post("/api/bundles").send({ text: changed }).expect(409);
    expect((refused.body as { message: string }).message).toContain("update it or to install a copy");
    expect(await db.client.pipelineVersion.count()).toBe(1);

    await agent.post("/api/bundles").send({ text: changed, mode: "update" }).expect(201);
    expect(await db.client.pipelineVersion.count()).toBe(2);
    expect(await db.client.app.count({ where: { kind: "USER" } })).toBe(1);

    const preview = (await agent.post("/api/bundles/check").send({ text: changed, mode: "copy" }).expect(201)).body as BundleCheckView;
    expect(preview.items.map((i) => [i.name, i.action])).toEqual([
      ["Disks 2", "create"],
      // M74-T2c3: its own title (titles may repeat).
      ["Disk prices", "create"],
    ]);
    const copy = (await agent.post("/api/bundles").send({ text: changed, mode: "copy" }).expect(201)).body as BundleCheckView;
    // M74-T2c2: a free acronym, and the copy's button names it so.
    const { pipelineId, name } = await db.client.pipeline.findFirstOrThrow({ where: { acronym: "disk_prices_2" } });
    expect(name).toBe("Disk prices");
    expect((await pressFetch(copy.items[0].id!)).pipelineId).toBe(pipelineId);
  });

  // M74-T2c3: what an import replaces is the pipeline of that acronym in the same App; titles may repeat
  it("never replaces another App's pipeline of the same acronym: its own gets a free one, what names it following", async () => {
    await agent.post("/api/bundles").send({ text: file(WITH_BUTTON, SAVE) }).expect(201);
    const theirs = await db.client.pipeline.findFirstOrThrow({ where: { acronym: "disk_prices" } });
    const other = file(WITH_BUTTON.replace("title: Disks", "title: Drives"), SAVE.replace("app: disks", "app: drives"));

    const preview = (await agent.post("/api/bundles/check").send({ text: other, mode: "update" }).expect(201)).body as BundleCheckView;
    expect(preview.ok).toBe(true);
    expect(preview.items.map((i) => [i.name, i.action])).toEqual([
      ["Drives", "create"],
      ["Disk prices", "create"],
    ]);
    const saved = (await agent.post("/api/bundles").send({ text: other, mode: "update" }).expect(201)).body as BundleCheckView;
    const drives = saved.items[0].id!;
    const mine = await db.client.pipeline.findFirstOrThrow({ where: { appId: drives } });
    // Two Apps, each with its "Disk prices": the new one under a free acronym, its button naming it so.
    expect([mine.name, mine.acronym]).toEqual(["Disk prices", "disk_prices_2"]);
    expect((await pressFetch(drives)).pipelineId).toBe(mine.pipelineId);
    expect(await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: theirs.pipelineId } })).toMatchObject({ acronym: "disk_prices", appId: theirs.appId });
    expect(await db.client.pipelineVersion.count({ where: { pipelineId: theirs.pipelineId } })).toBe(1);
  });

  const PACKAGE = `# my disks
app:
  title: Disks
  icon: cpu
  setup:
    - { kind: entities, type: disk, label: "The disks to watch" }
types:
  disk:
    key: id
    fields:
      id: { type: text, required: true }
      name: { type: text, required: true }
pages:
  - list: disk
    actions:
      - { label: Fetch, run: prices }
pipelines:
  after:
    title: After the prices
    trigger: { on: run.finished, pipeline: prices }
    steps:
      - { id: read, type: data.read, with: { type: disk, limit: 3 } }
  prices:
    title: Prices
    steps:
      - id: save
        type: data.save
        with:
          type: disk
          items:
            - { id: a, name: "WD Purple 8TB" }
`;

  it("imports an App with its pipelines from one structured file: under their titles, by their keys, held by id, with its checklist", async () => {
    const preview = await check(PACKAGE);
    expect(preview.items.map((i) => [i.kind, i.name, i.action])).toEqual([
      ["app", "Disks", "create"],
      ["pipeline", "After the prices", "create"],
      ["pipeline", "Prices", "create"],
    ]);
    const saved = (await agent.post("/api/bundles").send({ text: PACKAGE }).expect(201)).body as BundleCheckView;
    const appId = saved.items[0].id!;
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { acronym: "prices" } });
    expect((await pressFetch(appId)).pipelineId).toBe(pipelineId);
    const follower = await db.client.pipeline.findFirstOrThrow({ where: { acronym: "after" } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: follower.currentVersionId! } });
    expect((version.definition as { refs?: { pipelines: Record<string, string> } }).refs?.pipelines).toEqual({ prices: pipelineId });
    expect((await db.client.app.findUniqueOrThrow({ where: { appId } })).example).toEqual({
      id: "disks",
      needs: [{ kind: "entities", type: "disk", label: "The disks to watch" }],
    });

    // Exported the same way, and the same when imported again.
    const exported = (await agent.get(`/api/bundles/apps/${appId}`).expect(200)).body as BundleExportView;
    expect(exported.text).toContain("  setup:\n");
    expect(exported.text).toContain("run: prices");
    expect((await check(exported.text)).items.map((i) => i.action)).toEqual(["same", "same", "same"]);
    // M74-T2c3: keyed by acronym, each under its own title, and read back as the same.
    expect(exported.text).toContain("pipelines:\n  after:\n    title: After the prices\n");
    expect(exported.text).toContain("  prices:\n    title: Prices\n");
    expect(exported.text).not.toContain(" · ");
  });

  it("an update replaces the App's pipelines by their acronyms, though their titles changed", async () => {
    const saved = (await agent.post("/api/bundles").send({ text: PACKAGE }).expect(201)).body as BundleCheckView;
    const ids = saved.items.map((i) => i.id);
    const retitled = PACKAGE.replace("    title: Prices\n", "    title: Disk prices\n").replace("    title: After the prices\n", "    title: Afterwards\n");
    const update = (await agent.post("/api/bundles").send({ text: retitled, mode: "update" }).expect(201)).body as BundleCheckView;
    expect(update.items.map((i) => [i.name, i.action, i.id])).toEqual([
      ["Disks", "same", ids[0]],
      ["Afterwards", "update", ids[1]],
      ["Disk prices", "update", ids[2]],
    ]);
    expect(await db.client.pipeline.count()).toBe(2);
    expect((await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: ids[2]! } })).acronym).toBe("prices");
  });

  it("a copy of a structured file: the App under a free title, its pipelines under theirs and free acronyms", async () => {
    await agent.post("/api/bundles").send({ text: PACKAGE }).expect(201);
    const copy = (await agent.post("/api/bundles").send({ text: PACKAGE, mode: "copy" }).expect(201)).body as BundleCheckView;
    expect(copy.items.map((i) => i.name)).toEqual(["Disks 2", "After the prices", "Prices"]);
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { acronym: "prices_2" } });
    expect((await pressFetch(copy.items[0].id!)).pipelineId).toBe(pipelineId);
    // M74-T2c1: the copy's acronym is free too, and its pipelines are in it, the first install's in that one.
    const [first, second] = await db.client.app.findMany({ orderBy: { dateCreated: "asc" } });
    expect([first.acronym, second.acronym]).toEqual(["disks", "disks_2"]);
    expect(second.appId).toBe(copy.items[0].id);
    const inApp = async (acronym: string) => (await db.client.pipeline.findFirstOrThrow({ where: { acronym } })).appId;
    expect([await inApp("prices_2"), await inApp("after_2")]).toEqual([second.appId, second.appId]);
    expect([await inApp("prices"), await inApp("after")]).toEqual([first.appId, first.appId]);
  });

  it("says where a structured file has a problem", async () => {
    const line = (text: string) => PACKAGE.split("\n").findIndex((l) => l.includes(text)) + 1;
    const badField = await check(PACKAGE.replace("id: { type: text, required: true }", "id: { type: nope, required: true }"));
    expect(badField.items[0].errors[0]).toMatchObject({ path: "types.disk.fields.id.type", line: line("id: { type: text") });
    const badStep = await check(PACKAGE.replace("type: disk, limit: 3", "type: drive, limit: 3"));
    expect(badStep.items[1].errors[0].message).toContain("drive");
    expect(badStep.items[1].errors[0].line).toBe(line("  after:"));
    const unnamed = await check(PACKAGE.replace("    title: Prices\n", ""));
    expect(unnamed.errors[0]).toMatchObject({ path: "pipelines.prices.title", message: "a pipeline has a title" });
  });

  it("updates a field renamed with the pipeline that uses it, though the saved pipeline alone would break", async () => {
    await agent.post("/api/bundles").send({ text: file(APP, READ) }).expect(201);
    const renamed = file(APP.replace("price: { type: money", "cost: { type: money"), READ.replace("sort: price", "sort: cost"));
    expect(await check(renamed)).toMatchObject({ ok: true });
    const saved = await agent.post("/api/bundles").send({ text: renamed, mode: "update" });
    expect({ status: saved.status, message: (saved.body as { message?: string }).message }).toEqual({ status: 201, message: undefined });
  });

  it("saves nothing when a save fails halfway through the file", async () => {
    // The second pipeline's save fails, after the App and the first are in.
    const pipelines = api.app.get(PipelinesService);
    const create = pipelines.create.bind(pipelines);
    const failing = jest
      .spyOn(pipelines, "create")
      .mockImplementationOnce((...args) => create(...args))
      .mockRejectedValueOnce(new Error("The disk is full"));
    try {
      await agent.post("/api/bundles").send({ text: file(APP, SAVE, READ) }).expect(500);
    } finally {
      failing.mockRestore();
    }
    expect(await db.client.app.count({ where: { kind: "USER" } })).toBe(0);
    expect(await db.client.pipeline.count()).toBe(0);
  });
});
