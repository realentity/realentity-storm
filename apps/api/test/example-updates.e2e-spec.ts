import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppExampleRecord, type AppExampleView, type BundleCheckView, type ExampleUpdateCheckView } from "@realentity/storm-shared";
import type request from "supertest";
import { EXAMPLE_FILES } from "../src/bundles/example-files";
import { createTestApp, type TestApp } from "./support/test-app";

// A made-up example, as Storm would ship it, and the versions of it a later Storm ships.
const V1 = `app:
  title: Gadgets
  description: Gadgets to keep
types:
  gadget:
    key: name
    fields:
      name: { type: text, required: true }
      price: { type: number }
pipelines:
  keep_gadget:
    title: Keep a gadget
    steps:
      - id: save
        type: data.save
        with: { type: gadget, items: [{ name: Lamp, price: 10 }] }
  cheapest:
    title: Cheapest gadgets
    steps:
      - id: read
        type: data.read
        with: { type: gadget, sort: price, limit: 3 }
`;

// Tags on the App and its first pipeline; "Cheapest gadgets" no longer in it; "Count gadgets" new.
const V2 = `app:
  title: Gadgets
  description: Gadgets to keep, with tags
types:
  gadget:
    key: name
    fields:
      name: { type: text, required: true }
      price: { type: number }
      tags: { type: list, of: text }
pipelines:
  keep_gadget:
    title: Keep a gadget
    steps:
      - id: save
        type: data.save
        with: { type: gadget, items: [{ name: Lamp, price: 10, tags: [home] }] }
  count_gadgets:
    title: Count gadgets
    steps:
      - id: read
        type: data.read
        with: { type: gadget, limit: 100 }
`;

// The price gone: "Cheapest gadgets", which the update keeps, would no longer compile.
const V3 = V2.replace("      price: { type: number }\n", "").replace(", price: 10", "");

// Row 50: an App installed from one of Storm's examples, updated from it
describe("an App updated from its example", () => {
  const files: Record<string, string> = { gadgets: V1 };
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp({ overrides: [{ provide: EXAMPLE_FILES, useValue: () => files }] });
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    files.gadgets = V1;
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  /** Installed from the gallery, as its card does: a copy under free names, with the example it is. */
  const install = async () => {
    const saved = (await agent.post("/api/bundles").send({ text: files.gadgets, mode: "copy", example: { id: "gadgets", needs: [] } }).expect(201))
      .body as BundleCheckView;
    return saved.items.find((i) => i.kind === "app")!.id!;
  };
  const pipelinesOf = (appId: string) =>
    db.client.pipeline.findMany({ where: { appId }, orderBy: { name: "asc" }, select: { pipelineId: true, name: true, acronym: true, enabled: true } });
  const exampleOf = async (appId: string) => (await agent.get(`/api/apps/${appId}/example`).expect(200)).body as { example: AppExampleView | null };
  const check = async (appId: string) => (await agent.post(`/api/apps/${appId}/example/check`).expect(200)).body as ExampleUpdateCheckView;
  const versionOf = async (appId: string) => (await db.client.app.findUniqueOrThrow({ where: { appId }, select: { currentVersionId: true } })).currentVersionId;

  it("installed: which pipeline each became, by id; a newer example is one; updated, the App and its pipelines are as it is", async () => {
    const appId = await install();
    const [cheapest, keep] = await pipelinesOf(appId);
    const record = (await db.client.app.findUniqueOrThrow({ where: { appId }, select: { example: true } })).example as unknown as AppExampleRecord;
    expect(record).toMatchObject({ id: "gadgets", needs: [], pipelines: { keep_gadget: keep.pipelineId, cheapest: cheapest.pipelineId } });
    expect(record.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await exampleOf(appId)).toEqual({ example: { id: "gadgets", name: "Gadgets", newer: false } });
    await agent.patch(`/api/pipelines/${keep.pipelineId}`).send({ enabled: true }).expect(200);

    files.gadgets = V2;
    expect((await exampleOf(appId)).example?.newer).toBe(true);
    const checked = await check(appId);
    expect(checked.ok).toBe(true);
    expect(checked.items.map((i) => [i.kind, i.name, i.action, i.id])).toEqual([
      ["app", "Gadgets", "update", appId],
      ["pipeline", "Keep a gadget", "update", keep.pipelineId],
      ["pipeline", "Count gadgets", "create", null],
    ]);
    expect(checked.kept).toEqual([{ pipelineId: cheapest.pipelineId, name: "Cheapest gadgets" }]);
    expect(checked.skipped).toEqual([]);
    // Checked only: nothing saved.
    expect(await pipelinesOf(appId)).toHaveLength(2);

    const before = await versionOf(appId);
    await agent.post(`/api/apps/${appId}/example/update`).expect(200);
    expect(await versionOf(appId)).not.toBe(before);
    const app = await db.client.appVersion.findFirstOrThrow({ where: { appId }, orderBy: { version: "desc" }, select: { source: true } });
    expect(app.source).toContain("tags: { type: list, of: text }");
    // The one switched on stays on, the new one comes in off, the one the example dropped stays as it was.
    const after = await pipelinesOf(appId);
    expect(after.map((p) => [p.name, p.enabled])).toEqual([
      ["Cheapest gadgets", false],
      ["Count gadgets", false],
      ["Keep a gadget", true],
    ]);
    expect(after.find((p) => p.name === "Keep a gadget")!.pipelineId).toBe(keep.pipelineId);
    // Now as the example is: not newer, the same again, and the new pipeline recorded.
    expect((await exampleOf(appId)).example?.newer).toBe(false);
    expect((await check(appId)).items.every((i) => i.action === "same")).toBe(true);
    const updated = (await db.client.app.findUniqueOrThrow({ where: { appId }, select: { example: true } })).example as unknown as AppExampleRecord;
    expect(updated.pipelines).toEqual({
      keep_gadget: keep.pipelineId,
      cheapest: cheapest.pipelineId,
      count_gadgets: after.find((p) => p.name === "Count gadgets")!.pipelineId,
    });
  });

  it("a pipeline it keeps that the new App would break: refused, naming it, and nothing saved", async () => {
    const appId = await install();
    files.gadgets = V3;
    const checked = await check(appId);
    expect(checked.ok).toBe(false);
    expect(checked.broken.map((p) => p.name)).toEqual(["Cheapest gadgets"]);
    const before = await versionOf(appId);
    await agent.post(`/api/apps/${appId}/example/update`).expect(400);
    expect(await versionOf(appId)).toBe(before);
    expect(await pipelinesOf(appId)).toHaveLength(2);
  });

  it("installed twice: the copy is updated as itself, under its own names, and the first is left as it is", async () => {
    const first = await install();
    const copy = await install();
    const firstPipelines = await pipelinesOf(first);
    const copyPipelines = await pipelinesOf(copy);
    expect(copyPipelines.map((p) => p.acronym)).not.toEqual(firstPipelines.map((p) => p.acronym));

    files.gadgets = V2;
    const checked = await check(copy);
    expect(checked.ok).toBe(true);
    expect(checked.items.filter((i) => i.id !== null).map((i) => i.id)).toEqual([copy, copyPipelines.find((p) => p.name === "Keep a gadget")!.pipelineId]);
    const before = await versionOf(first);
    await agent.post(`/api/apps/${copy}/example/update`).expect(200);
    expect(await versionOf(first)).toBe(before);
    expect((await db.client.app.findUniqueOrThrow({ where: { appId: copy }, select: { name: true, acronym: true } })).acronym).toBe("gadgets_2");
    expect((await pipelinesOf(copy)).map((p) => p.name)).toEqual(["Cheapest gadgets", "Count gadgets", "Keep a gadget"]);
    expect(await pipelinesOf(first)).toHaveLength(2);
  });

  it("a pipeline deleted since it was installed isn't added back", async () => {
    const appId = await install();
    const [cheapest] = await pipelinesOf(appId);
    await agent.delete(`/api/pipelines/${cheapest.pipelineId}`).expect(204);
    files.gadgets = V1.replace("description: Gadgets to keep", "description: Gadgets to keep, and more");
    const checked = await check(appId);
    expect(checked.skipped).toEqual(["Cheapest gadgets"]);
    expect(checked.items.map((i) => i.name)).toEqual(["Gadgets", "Keep a gadget"]);
    await agent.post(`/api/apps/${appId}/example/update`).expect(200);
    expect((await pipelinesOf(appId)).map((p) => p.name)).toEqual(["Keep a gadget"]);
  });

  it("installed before Storm recorded it: not known whether newer; matched by acronym in the App, one new in the example new", async () => {
    const appId = await install();
    await db.client.app.update({ where: { appId }, data: { example: { id: "gadgets", needs: [] } } });
    expect(await exampleOf(appId)).toEqual({ example: { id: "gadgets", name: "Gadgets", newer: null } });
    files.gadgets = V2;
    const checked = await check(appId);
    expect(checked.ok).toBe(true);
    expect(checked.items.map((i) => i.action)).toEqual(["update", "update", "create"]);

    await agent.post(`/api/apps/${appId}/example/update`).expect(200);
    expect((await pipelinesOf(appId)).map((p) => p.name)).toEqual(["Cheapest gadgets", "Count gadgets", "Keep a gadget"]);
  });

  it("installed before Storm recorded it, as a copy: one it may have been installed as isn't guessed, and nothing is saved", async () => {
    await install();
    const copy = await install();
    await db.client.app.update({ where: { appId: copy }, data: { example: { id: "gadgets", needs: [] } } });
    // The copy's pipelines have acronyms of their own: the example's are the first App's, so none is guessed.
    files.gadgets = V2;
    const stopped = await check(copy);
    expect(stopped.ok).toBe(false);
    expect(stopped.errors[0].message).toMatch(/^"Keep a gadget" can't be matched with one of this App's pipelines/);
    const before = await versionOf(copy);
    await agent.post(`/api/apps/${copy}/example/update`).expect(400);
    expect(await versionOf(copy)).toBe(before);
    expect((await pipelinesOf(copy)).map((p) => p.name)).toEqual(["Cheapest gadgets", "Keep a gadget"]);
  });

  it("an App not from one of Storm's examples has none to update from", async () => {
    const saved = (await agent.post("/api/bundles").send({ text: V1 }).expect(201)).body as BundleCheckView;
    const appId = saved.items.find((i) => i.kind === "app")!.id!;
    expect(await exampleOf(appId)).toEqual({ example: null });
    await agent.post(`/api/apps/${appId}/example/check`).expect(404);
    await agent.post(`/api/apps/${appId}/example/update`).expect(404);
  });
});
