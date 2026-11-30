import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type AppDraftConflictView, type BundleCheckView, type BundleExportView, type PipelineDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { AppsService } from "../src/apps/apps.service";
import { createTestApp, type TestApp } from "./support/test-app";

const APP = `# my disks, from shops
name: Disks
icon: cpu
types:
  Disk:
    key: id                # one per shop's product id
    fields:
      id: { type: text, required: true }
      name: { type: text, required: true }
      price: { type: money, currency: currency }
      currency: { type: text }
`;

const SAVE = `name: Disk prices
app: Disks
steps:
  - id: save
    type: data.save
    with:
      type: Disk
      items:
        - { id: a, name: "WD Purple 8TB", price: 399, currency: BGN }
`;

const READ = `name: Cheapest disks
app: Disks
steps:
  - id: read
    type: data.read
    with: { type: Disk, sort: price, limit: 3 }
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
    expect(await db.client.app.count()).toBe(0);

    const saved = (await agent.post("/api/bundles").send({ text }).expect(201)).body as BundleCheckView;
    const appId = saved.items[0].id!;
    const app = (await agent.get(`/api/apps/${appId}`).expect(200)).body as AppDetailView;
    expect(app.source).toBe(APP);
    expect(app.pipelines.map((p) => p.name).sort()).toEqual(["Cheapest disks", "Disk prices"]);

    // Exported as one file, the App with its pipelines in it; imported again, nothing changes.
    const exported = (await agent.get(`/api/bundles/apps/${appId}`).expect(200)).body as BundleExportView;
    expect(exported.filename).toBe("disks.yaml");
    expect(exported.text).toContain("app:\n  name: Disks\n");
    expect(exported.text).toContain("pipelines:\n  cheapestDisks:\n    fullName: Cheapest disks\n");
    expect((await check(exported.text)).items.map((i) => i.action)).toEqual(["same", "same", "same"]);

    // M72-T6: a type's description alone is a change too.
    const described = await check(file(APP.replace("  Disk:\n", "  Disk:\n    description: A disk on sale\n"), SAVE, READ));
    expect(described.items.map((i) => i.action)).toEqual(["update", "same", "same"]);
    expect(described.items[0].changes).toEqual(["Disk description: none → A disk on sale"]);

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
    const broken = file(APP, SAVE.replace("type: Disk\n", "type: Drive\n"), READ);
    const preview = await check(broken);
    expect(preview.ok).toBe(false);
    const save = preview.items.find((i) => i.name === "Disk prices")!;
    expect(save.errors[0].message).toContain("Drive");
    expect(save.errors[0].line).toBe(APP.split("\n").length + 1);
    const refused = await agent.post("/api/bundles").send({ text: broken }).expect(400);
    expect((refused.body as BundleCheckView).items).toHaveLength(3);
    expect(await db.client.app.count()).toBe(0);
    expect(await db.client.pipeline.count()).toBe(0);

    // An App with a problem: on its line in the file; its pipelines say so.
    const badApp = await check(file(APP.replace("currency: currency }", "currency: nope }"), READ));
    expect(badApp.items[0].errors).toEqual([expect.objectContaining({ path: "types.Disk.fields.price.currency", line: 10 })]);
    expect(badApp.items[1].errors.map((e) => e.message)).toContain("Its App in this file has problems");

    // Neither an App nor a pipeline; two Apps.
    expect((await check("just: a map\n")).errors[0].message).toContain("neither");
    expect((await check(file(APP, APP))).errors[0].message).toContain("One App a file");
  });

  it("refuses an App that would break one of the user's pipelines the file leaves out, and imports a pipeline alone", async () => {
    await agent
      .post("/api/bundles")
      .send({ text: file(APP, SAVE) })
      .expect(201);
    const preview = await check(APP.replace("  Disk:", "  Drive:"));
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
  - list: Disk
    actions:
      - { label: Fetch, run: Disk prices }
`;
  const rename = async (name: string, to: string) => {
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { name } });
    await agent
      .post(`/api/pipelines/${pipelineId}/versions`)
      .send({ source: SAVE.replace(`name: ${name}`, `name: ${to}`) })
      .expect(201);
    return pipelineId;
  };
  const pressFetch = async (appId: string) => (await agent.post(`/api/apps/${appId}/actions/Disk/0`).send({}).expect(202)).body as { pipelineId: string };

  it("a button of an imported App starts its pipeline after the pipeline is renamed", async () => {
    const saved = (await agent.post("/api/bundles").send({ text: file(WITH_BUTTON, SAVE) }).expect(201)).body as BundleCheckView;
    const pipelineId = await rename("Disk prices", "Disk prices daily");
    expect((await pressFetch(saved.items[0].id!)).pipelineId).toBe(pipelineId);
  });

  it("a button installed before this was bound follows the first rename too", async () => {
    const saved = (await agent.post("/api/bundles").send({ text: file(WITH_BUTTON, SAVE) }).expect(201)).body as BundleCheckView;
    await db.client.appVersion.updateMany({ data: { refs: { pipelines: {} } } });
    const pipelineId = await rename("Disk prices", "Disk prices daily");
    expect((await pressFetch(saved.items[0].id!)).pipelineId).toBe(pipelineId);
  });

  it("a pipeline holds by id the one it follows, saved after it in the file", async () => {
    const after = `name: After the prices
app: Disks
trigger: { on: run.finished, pipeline: Disk prices }
steps:
  - id: read
    type: data.read
    with: { type: Disk, limit: 3 }
`;
    await agent.post("/api/bundles").send({ text: file(APP, after, SAVE) }).expect(201);
    const follower = await db.client.pipeline.findFirstOrThrow({ where: { name: "After the prices" } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: follower.currentVersionId! } });
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { name: "Disk prices" } });
    expect((version.definition as { refs?: { pipelines: Record<string, string> } }).refs?.pipelines).toEqual({ "Disk prices": pipelineId });
  });

  it("asks what to do with a file that is here already: its next version, or a copy with what refers to it renamed", async () => {
    const text = file(WITH_BUTTON, SAVE);
    await agent.post("/api/bundles").send({ text }).expect(201);
    const changed = file(WITH_BUTTON, SAVE.replace("price: 399", "price: 349"));

    const refused = await agent.post("/api/bundles").send({ text: changed }).expect(409);
    expect((refused.body as { message: string }).message).toContain("update it or to install a copy");
    expect(await db.client.pipelineVersion.count()).toBe(1);

    await agent.post("/api/bundles").send({ text: changed, mode: "update" }).expect(201);
    expect(await db.client.pipelineVersion.count()).toBe(2);
    expect(await db.client.app.count()).toBe(1);

    const preview = (await agent.post("/api/bundles/check").send({ text: changed, mode: "copy" }).expect(201)).body as BundleCheckView;
    expect(preview.items.map((i) => [i.name, i.action])).toEqual([
      ["Disks 2", "create"],
      ["Disk prices (2)", "create"],
    ]);
    const copy = (await agent.post("/api/bundles").send({ text: changed, mode: "copy" }).expect(201)).body as BundleCheckView;
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { name: "Disk prices (2)" } });
    expect((await pressFetch(copy.items[0].id!)).pipelineId).toBe(pipelineId);
  });

  // M72-T7
  it("an update that removes something says so in its check, and saves none of the file until each line is agreed to", async () => {
    await agent.post("/api/bundles").send({ text: file(APP, SAVE) }).expect(201);
    const { appId } = await db.client.app.findFirstOrThrow();
    const disk = (key: string) => db.client.dataEntity.create({ data: { appId, type: "Disk", key, value: { id: key, name: "Red", price: 1, currency: "BGN" } } });
    await disk("a");
    // The App without its currency, and its pipeline's next version with it.
    const text = file(
      APP.replace("price: { type: money, currency: currency }", "price: { type: money }").replace("      currency: { type: text }\n", ""),
      SAVE.replace("price: 399", "price: 349"),
    );
    const lost = (losses: string[]) => losses.filter((l) => l.startsWith("Disk.currency removed"));
    const asked = async (losses?: string[]) => (await agent.post("/api/bundles").send({ text, mode: "update", ...(losses ? { losses } : {}) }).expect(409)).body as AppDraftConflictView;

    const preview = await check(text);
    expect(preview.ok).toBe(true);
    expect(lost(preview.losses)).toEqual([expect.stringMatching(/removed: values of 1 item deleted permanently$/)]);
    const first = await asked();
    expect(first.losses).toEqual(preview.losses);
    expect(first.message).toBe('Saving "Disks" changes saved data');

    await disk("b");
    const second = await asked(first.losses);
    expect(lost(second.losses)).toEqual([expect.stringMatching(/removed: values of 2 items deleted permanently$/)]);
    expect([await db.client.appVersion.count(), await db.client.pipelineVersion.count()]).toEqual([1, 1]);

    // A copy takes nothing from the App there is.
    const copy = (await agent.post("/api/bundles/check").send({ text, mode: "copy" }).expect(201)).body as BundleCheckView;
    expect(copy.losses).toEqual([]);

    await agent.post("/api/bundles").send({ text, mode: "update", losses: second.losses }).expect(201);
    expect([await db.client.appVersion.count(), await db.client.pipelineVersion.count()]).toEqual([2, 2]);
  });

  it("never replaces another App's pipeline of the same name", async () => {
    await agent.post("/api/bundles").send({ text: file(APP, SAVE) }).expect(201);
    const other = file(APP.replace("name: Disks", "name: Drives"), SAVE.replace("app: Disks", "app: Drives"));

    const preview = (await agent.post("/api/bundles/check").send({ text: other, mode: "update" }).expect(201)).body as BundleCheckView;
    expect(preview.ok).toBe(false);
    expect(preview.items[1].errors[0].message).toContain('another pipeline, in "Disks"');
    await agent.post("/api/bundles").send({ text: other, mode: "update" }).expect(400);
    expect(await db.client.pipelineVersion.count()).toBe(1);

    const copy = (await agent.post("/api/bundles/check").send({ text: other, mode: "copy" }).expect(201)).body as BundleCheckView;
    expect(copy.ok).toBe(true);
    expect(copy.items.map((i) => i.name)).toEqual(["Drives", "Disk prices (2)"]);
  });

  const PACKAGE = `# my disks
app:
  name: Disks
  icon: cpu
  setup:
    - { kind: entities, type: Disk, label: "The disks to watch" }
types:
  Disk:
    key: id
    fields:
      id: { type: text, required: true }
      name: { type: text, required: true }
pages:
  - list: Disk
    actions:
      - { label: Fetch, run: prices }
pipelines:
  after:
    name: After the prices
    trigger: { on: run.finished, pipeline: prices }
    steps:
      - { id: read, type: data.read, with: { type: Disk, limit: 3 } }
  prices:
    name: Prices
    steps:
      - id: save
        type: data.save
        with:
          type: Disk
          items:
            - { id: a, name: "WD Purple 8TB" }
`;

  it("imports an App with its pipelines from one structured file: named after the App, held by id, with its checklist", async () => {
    const preview = await check(PACKAGE);
    expect(preview.items.map((i) => [i.kind, i.name, i.action])).toEqual([
      ["app", "Disks", "create"],
      ["pipeline", "Disks · After the prices", "create"],
      ["pipeline", "Disks · Prices", "create"],
    ]);
    const saved = (await agent.post("/api/bundles").send({ text: PACKAGE }).expect(201)).body as BundleCheckView;
    const appId = saved.items[0].id!;
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { name: "Disks · Prices" } });
    expect((await pressFetch(appId)).pipelineId).toBe(pipelineId);
    const follower = await db.client.pipeline.findFirstOrThrow({ where: { name: "Disks · After the prices" } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: follower.currentVersionId! } });
    expect((version.definition as { refs?: { pipelines: Record<string, string> } }).refs?.pipelines).toEqual({ "Disks · Prices": pipelineId });
    expect((await db.client.app.findUniqueOrThrow({ where: { appId } })).example).toEqual({
      id: "disks",
      needs: [{ kind: "entities", type: "Disk", label: "The disks to watch" }],
    });

    // Exported the same way, and the same when imported again.
    const exported = (await agent.get(`/api/bundles/apps/${appId}`).expect(200)).body as BundleExportView;
    expect(exported.text).toContain("  setup:\n");
    expect(exported.text).toContain("run: prices");
    expect((await check(exported.text)).items.map((i) => i.action)).toEqual(["same", "same", "same"]);
  });

  it("a copy of a structured file is named after the copy", async () => {
    await agent.post("/api/bundles").send({ text: PACKAGE }).expect(201);
    const copy = (await agent.post("/api/bundles").send({ text: PACKAGE, mode: "copy" }).expect(201)).body as BundleCheckView;
    expect(copy.items.map((i) => i.name)).toEqual(["Disks 2", "Disks 2 · After the prices", "Disks 2 · Prices"]);
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { name: "Disks 2 · Prices" } });
    expect((await pressFetch(copy.items[0].id!)).pipelineId).toBe(pipelineId);
  });

  it("says where a structured file has a problem", async () => {
    const line = (text: string) => PACKAGE.split("\n").findIndex((l) => l.includes(text)) + 1;
    const badField = await check(PACKAGE.replace("id: { type: text, required: true }", "id: { type: nope, required: true }"));
    expect(badField.items[0].errors[0]).toMatchObject({ path: "types.Disk.fields.id.type", line: line("id: { type: text") });
    const badStep = await check(PACKAGE.replace("type: Disk, limit: 3", "type: Drive, limit: 3"));
    expect(badStep.items[1].errors[0].message).toContain("Drive");
    expect(badStep.items[1].errors[0].line).toBe(line("  after:"));
    const unnamed = await check(PACKAGE.replace("    name: Prices\n", ""));
    expect(unnamed.errors[0]).toMatchObject({ path: "pipelines.prices", message: "a pipeline has a name" });
  });

  it("updates a field renamed with the pipeline that uses it, though the saved pipeline alone would break", async () => {
    await agent.post("/api/bundles").send({ text: file(APP, READ) }).expect(201);
    const renamed = file(APP.replace("price: { type: money", "cost: { type: money"), READ.replace("sort: price", "sort: cost"));
    expect(await check(renamed)).toMatchObject({ ok: true, losses: ["Disk.price removed"] });
    const saved = await agent.post("/api/bundles").send({ text: renamed, mode: "update", losses: ["Disk.price removed"] });
    expect({ status: saved.status, message: (saved.body as { message?: string }).message }).toEqual({ status: 201, message: undefined });
  });

  it("saves nothing when a save fails halfway through the file", async () => {
    // The second pipeline's save fails, after the App and the first are in.
    const failing = jest.spyOn(AppsService.prototype, "bindPipeline").mockResolvedValueOnce().mockRejectedValueOnce(new Error("The disk is full"));
    try {
      await agent.post("/api/bundles").send({ text: file(APP, SAVE, READ) }).expect(500);
    } finally {
      failing.mockRestore();
    }
    expect(await db.client.app.count()).toBe(0);
    expect(await db.client.pipeline.count()).toBe(0);
  });
});
