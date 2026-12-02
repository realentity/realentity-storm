import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { QUEUES } from "@realentity/storm-queue";
import { isSealed, type AppDetailView, type DataAction, type DataActionPreview, type FileRef } from "@realentity/storm-shared";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";

const BILLS = `name: Bills
types:
  Bill:
    key: id
    stages:
      field: status
      initial: new
      states: [new, sent, paid]
      moves:
        - { from: new, to: [sent] }
        - { from: sent, to: [paid] }
    fields:
      id: { type: text, required: true }
      vat: { type: text }
      note: { type: text }
      scan: { type: file }
      token: { type: text, encrypted: true }
  Old:
    key: id
    fields:
      id: { type: text, required: true }
      scan: { type: file }
pages:
  - list: Bill
    columns: [vat, note, status]
    add: true
  - form: Bill
    fields: [note, scan, token]
  - list: Old
    add: true
  - form: Old
    fields: [scan]
`;

const TELL_VAT = `name: Tell vat
app: Bills
steps:
  - id: read
    type: data.read
    with: { type: Bill }
  - id: tell
    type: notify.telegram
    forEach: "{{read.items}}"
    with: { text: "{{item.vat}}" }
`;

const NOTES = `name: Notes
app: Bills
steps:
  - id: read
    type: data.read
    with: { type: Bill }
  - id: map
    type: data.map
    with: { from: "{{read.items}}", expression: "[$.note]" }
`;

const PDF = Buffer.from("%PDF-1.4\n% a receipt\n%%EOF\n");

// M72-T7e: what the user does to a paused App's data: a field's values, a type's items or its stage data deleted, or
// its items moved to another stage; never the App
describe("an App's data actions", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let documentsDir: string;
  let appId: string;

  beforeAll(async () => {
    documentsDir = await mkdtemp(join(tmpdir(), "storm-api-data-actions-"));
    process.env.DOCUMENTS_DIR = documentsDir;
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    appId = ((await agent.post("/api/apps").send({ source: BILLS }).expect(201)).body as AppDetailView).appId;
    await agent.post("/api/pipelines").send({ source: TELL_VAT }).expect(201);
    await agent.post("/api/pipelines").send({ source: NOTES }).expect(201);
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
    await rm(join(documentsDir, "app-files"), { recursive: true, force: true });
  });

  afterAll(async () => {
    await db.close();
    await api.close();
    delete process.env.DOCUMENTS_DIR;
    await rm(documentsDir, { recursive: true, force: true });
  });

  const onDisk = async () => (await readdir(join(documentsDir, "app-files")).catch(() => [])).length;
  const item = (key: string, value: object = {}, more: object = {}, type = "Bill") =>
    db.client.dataEntity.create({ data: { appId, type, key, value: { id: key, ...value }, ...more } });
  const row = (key: string, type = "Bill") => db.client.dataEntity.findUnique({ where: { appId_type_key: { appId, type, key } } });
  const attached = async (key: string, type = "Bill") => {
    const file = (await agent.post(`/api/apps/${appId}/files`).field("type", type).field("field", "scan").attach("file", PDF, "scan.pdf").expect(201)).body as FileRef;
    await agent.put(`/api/apps/${appId}/pages/${type}/${key}/values`).send({ values: { scan: file.id } }).expect(200);
    return file;
  };
  const pause = (paused = true) => agent.put(`/api/apps/${appId}/paused`).send({ paused }).expect(200);
  const preview = async (action: DataAction) => (await agent.post(`/api/apps/${appId}/data/preview`).send({ action }).expect(200)).body as DataActionPreview;
  const run = (action: DataAction, expect: DataActionPreview["counts"]) => agent.post(`/api/apps/${appId}/data`).send({ action, expect });
  const messages = (p: DataActionPreview) => p.refusals.map((r) => `${r.path ? `${r.path}: ` : ""}${r.message}`);

  it("is refused until the App is paused and none of its runs is left; then it is looked at, nothing changed", async () => {
    await item("a", { note: "x" });
    const note: DataAction = { kind: "deleteField", type: "Bill", field: "note" };
    expect(messages(await preview(note))).toEqual(['Pause "Bills" first: its data is changed only while it is paused']);
    await pause();
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { name: "Notes" } });
    await agent.post(`/api/pipelines/${pipelineId}/runs`).send({ dryRun: true }).expect(202);
    expect(messages(await preview(note))).toEqual(["1 run of it isn't over: let it finish, or cancel it"]);
    await run(note, { items: 1, values: 1, files: 0 }).expect(409);
    await db.client.run.updateMany({ data: { status: "ABORTED" } });
    expect(await preview(note)).toEqual({ target: "Bill.note", counts: { items: 1, values: 1, files: 0 }, refusals: [], mentions: ["Notes"] });
    expect((await row("a"))?.value).toEqual({ id: "a", note: "x" });
  });

  it("a field's values go, the pipelines' and the user's, its files from disk; as seen, said in the history, telling no pipeline", async () => {
    await item("a", { note: "x" }, { mine: { note: "y" } });
    await item("b", { note: "z" }, { removedAt: new Date() });
    await item("c");
    const scan = await attached("a");
    await item("d", { note: "w", token: "k" });
    await agent.put(`/api/apps/${appId}/pages/Bill/d/values`).send({ values: { token: "s3cret" } }).expect(200);
    await db.client.$executeRaw`DELETE FROM pgboss.job WHERE name = ${QUEUES.events}`;
    await pause();

    const note: DataAction = { kind: "deleteField", type: "Bill", field: "note" };
    const seen = await preview(note);
    expect(seen).toMatchObject({ counts: { items: 3, values: 4, files: 0 }, refusals: [] });
    // Not what was seen: nothing done.
    expect(((await run(note, { items: 2, values: 3, files: 0 }).expect(409)).body as { message: string }).message).toBe(
      "What it would change has changed since you looked: look again",
    );
    expect((await row("a"))?.mine).toEqual({ note: "y", scan });
    await run(note, seen.counts).expect(200);
    expect(await db.client.dataEntity.findMany({ where: { appId }, orderBy: { key: "asc" }, select: { key: true, value: true, mine: true } })).toEqual([
      { key: "a", value: { id: "a" }, mine: { scan } },
      { key: "b", value: { id: "b" }, mine: {} },
      { key: "c", value: { id: "c" }, mine: {} },
      expect.objectContaining({ key: "d", value: { id: "d", token: "k" } }) as unknown,
    ]);

    const files: DataAction = { kind: "deleteField", type: "Bill", field: "scan" };
    expect(await onDisk()).toBe(1);
    const scans = await preview(files);
    expect(scans.counts).toEqual({ items: 1, values: 1, files: 1 });
    await run(files, scans.counts).expect(200);
    expect(await db.client.appFile.count({ where: { appId } })).toBe(0);
    expect(await onDisk()).toBe(0);

    const token: DataAction = { kind: "deleteField", type: "Bill", field: "token" };
    expect(isSealed(((await row("d"))?.mine as { token: unknown }).token)).toBe(true);
    await run(token, (await preview(token)).counts).expect(200);
    expect(await row("d")).toMatchObject({ value: { id: "d" }, mine: {} });

    const app = (await agent.get(`/api/apps/${appId}`).expect(200)).body as AppDetailView;
    expect(app.dataActions.map(({ kind, target, counts }) => ({ kind, target, counts }))).toEqual([
      { kind: "deleteField", target: "Bill.token", counts: { items: 1, values: 2, files: 0 } },
      { kind: "deleteField", target: "Bill.scan", counts: { items: 1, values: 1, files: 1 } },
      { kind: "deleteField", target: "Bill.note", counts: { items: 3, values: 4, files: 0 } },
    ]);
    expect(app.version).toBe(1);
    expect(await db.client.$queryRaw<unknown[]>`SELECT 1 FROM pgboss.job WHERE name = ${QUEUES.events}`).toEqual([]);
    // Empty now, the field goes with a save of the App.
    await agent.put(`/api/apps/${appId}`).send({ source: BILLS.replace("      note: { type: text }\n", "").replace("vat, note, status", "vat, status").replace("[note, scan, token]", "[scan, token]") }).expect(200);
  });

  it("is refused while a pipeline uses what it deletes; a pipeline naming it in what the check can't follow is said", async () => {
    await item("a", { vat: "1", note: "x" });
    await pause();
    expect(messages(await preview({ kind: "deleteField", type: "Bill", field: "vat" }))).toEqual([expect.stringMatching(/^Tell vat: /) as string]);
    expect(messages(await preview({ kind: "deleteItems", type: "Bill" }))).toEqual(expect.arrayContaining([expect.stringMatching(/^Tell vat: /) as string]));
    expect(await preview({ kind: "deleteField", type: "Bill", field: "note" })).toMatchObject({ refusals: [], mentions: ["Notes"] });
    expect(messages(await preview({ kind: "deleteField", type: "Bill", field: "id" }))).toEqual(["id is Bill's key: delete its items instead"]);
    expect(messages(await preview({ kind: "deleteField", type: "Bill", field: "status" }))).toEqual(["status is Bill's stage: delete its stage data instead"]);
    expect(messages(await preview({ kind: "deleteField", type: "Bill", field: "missing" }))).toEqual(["There is nothing to change"]);
    await agent.post(`/api/apps/${appId}/data/preview`).send({ action: { kind: "deleteItems", type: "Nope" } }).expect(404);
  });

  it("a type's items go, with their files; its stage data goes; items move to another stage, a date only where there is none", async () => {
    await item("o1", {}, {}, "Old");
    await item("o2", {}, { removedAt: new Date() }, "Old");
    await attached("o1", "Old");
    await item("a", {}, { stage: "sent", stageDates: { new: "2026-11-01T00:00:00.000Z", sent: "2026-11-02T00:00:00.000Z" } });
    await item("b", {}, { stage: "sent", stageDates: { paid: "2026-11-03T00:00:00.000Z" } });
    await item("c");
    await pause();

    const old: DataAction = { kind: "deleteItems", type: "Old" };
    expect((await preview(old)).counts).toEqual({ items: 2, values: 0, files: 1 });
    await run(old, { items: 2, values: 0, files: 1 }).expect(200);
    expect(await db.client.dataEntity.count({ where: { appId, type: "Old" } })).toBe(0);
    expect([await db.client.appFile.count({ where: { appId } }), await onDisk()]).toEqual([0, 0]);

    const move: DataAction = { kind: "moveStage", type: "Bill", from: "sent", to: "paid" };
    expect(await preview(move)).toMatchObject({ target: "Bill: sent → paid", counts: { items: 2, values: 2, files: 0 }, refusals: [] });
    await run(move, { items: 2, values: 2, files: 0 }).expect(200);
    const [a, b, c] = [await row("a"), await row("b"), await row("c")];
    expect(a).toMatchObject({ stage: "paid", stageDates: { new: "2026-11-01T00:00:00.000Z", sent: "2026-11-02T00:00:00.000Z", paid: expect.any(String) as string } });
    expect(b).toMatchObject({ stage: "paid", stageDates: { paid: "2026-11-03T00:00:00.000Z" } });
    expect(c).toMatchObject({ stage: null });
    expect(messages(await preview({ kind: "moveStage", type: "Bill", from: "paid", to: "lost" }))).toEqual(["lost isn't one of Bill's stages"]);

    const unstaged: DataAction = { kind: "moveStage", type: "Bill", from: null, to: "sent" };
    await run(unstaged, (await preview(unstaged)).counts).expect(200);
    expect(await row("c")).toMatchObject({ stage: "sent" });

    // A page shows the stage: refused, as a save without stages would be, until the page doesn't.
    const stages: DataAction = { kind: "deleteStages", type: "Bill" };
    expect(messages(await preview(stages))).toEqual(['Without it, "Bills" would have problems: pages.0.columns.2 Bill has no field "status"']);
    await agent.put(`/api/apps/${appId}`).send({ source: BILLS.replace("vat, note, status", "vat, note") }).expect(200);
    expect(await preview(stages)).toMatchObject({ counts: { items: 3, values: 3, files: 0 }, refusals: [] });
    await run(stages, { items: 3, values: 3, files: 0 }).expect(200);
    expect(await db.client.dataEntity.findMany({ where: { appId, type: "Bill" }, select: { stage: true, stageDates: true } })).toEqual([
      { stage: null, stageDates: {} },
      { stage: null, stageDates: {} },
      { stage: null, stageDates: {} },
    ]);
  });
});
