import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { QUEUES } from "@realentity/storm-queue";
import { isSealed, type AppDetailView, type DataAction, type DataActionPreview, type FileRef } from "@realentity/storm-shared";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { itemKey, typeIdOf } from "./support/type-ids";

const BILLS = `title: Bills
types:
  bill:
    key: id
    stages:
      field: status
      initial: new
      states: [new, sent, paid]
      moves:
        - { from: new, to: [sent] }
        - { from: sent, to: [paid], by: [me, pipeline] }
    fields:
      id: { type: text, required: true }
      vat: { type: text }
      note: { type: text }
      scan: { type: file }
      token: { type: text, encrypted: true }
  old:
    key: id
    fields:
      id: { type: text, required: true }
      scan: { type: file }
pages:
  - list: bill
    columns: [vat, note, status]
    add: true
  - form: bill
    fields: [note, scan, token]
  - list: old
    add: true
  - form: old
    fields: [scan]
`;

const TELL_VAT = `title: Tell vat
app: bills
steps:
  - id: read
    type: data.read
    with: { type: bill }
  - id: tell
    type: notify.telegram
    forEach: "{{read.items}}"
    with: { text: "{{item.vat}}" }
`;

const MARK_PAID = `title: Mark paid
app: bills
steps:
  - id: read
    type: data.read
    with: { type: bill }
  - id: saved
    type: data.save
    with: { items: "{{read.items}}", type: bill, stage: paid }
`;

const NOTES = `title: Notes
app: bills
steps:
  - id: read
    type: data.read
    with: { type: bill }
  - id: map
    type: data.map
    with: { from: "{{read.items}}", expression: "[$.note]" }
`;

const PDF = Buffer.from("%PDF-1.4\n% a receipt\n%%EOF\n");

const PLACES = `title: Places
types:
  place:
    key: id
    fields:
      id: { type: text, required: true }
      city: { type: text }
      town: { type: text }
      code: { type: text }
      count: { type: number }
      tip: { type: text, mine: true }
      secret: { type: text, encrypted: true }
      scan: { type: file }
      copy: { type: file }
      photo: { type: image }
      picture: { type: image }
pages:
  - list: place
    add: true
  - form: place
    fields: [city, tip, scan, photo]
`;

// M72-T7e: what the user does to a paused App's data: a field's values, a type's items or its stage data deleted, its
// items moved to another stage, or a field copied to another; never the App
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
  const item = async (key: string, value: object = {}, more: object = {}, type = "bill") =>
    db.client.dataEntity.create({ data: { appId, typeId: await typeIdOf(db.client, appId, type), key, value: { id: key, ...value }, ...more } });
  const row = async (key: string, type = "bill") => db.client.dataEntity.findUnique({ where: await itemKey(db.client, appId, type, key) });
  const attached = async (key: string, type = "bill") => {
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
    const note: DataAction = { kind: "deleteField", type: "bill", field: "note" };
    expect(messages(await preview(note))).toEqual(['Pause "Bills" first: its data is changed only while it is paused']);
    await pause();
    const { pipelineId } = await db.client.pipeline.findFirstOrThrow({ where: { name: "Notes" } });
    await agent.post(`/api/pipelines/${pipelineId}/runs`).send({ dryRun: true }).expect(202);
    expect(messages(await preview(note))).toEqual(["1 run of it isn't over: let it finish, or cancel it"]);
    await run(note, { items: 1, values: 1, files: 0, skipped: 0 }).expect(409);
    await db.client.run.updateMany({ data: { status: "ABORTED" } });
    expect(await preview(note)).toEqual({ target: "bill.note", counts: { items: 1, values: 1, files: 0, skipped: 0 }, refusals: [], mentions: ["Notes"], skipped: [], bytes: 0 });
    expect((await row("a"))?.value).toEqual({ id: "a", note: "x" });
  });

  it("a field's values go, the pipelines' and the user's, its files from disk; as seen, said in the history, telling no pipeline", async () => {
    await item("a", { note: "x" }, { mine: { note: "y" } });
    await item("b", { note: "z" }, { removedAt: new Date() });
    await item("c");
    const scan = await attached("a");
    await item("d", { note: "w", token: "k" });
    await agent.put(`/api/apps/${appId}/pages/bill/d/values`).send({ values: { token: "s3cret" } }).expect(200);
    await db.client.$executeRaw`DELETE FROM pgboss.job WHERE name = ${QUEUES.events}`;
    await pause();

    const note: DataAction = { kind: "deleteField", type: "bill", field: "note" };
    const seen = await preview(note);
    expect(seen).toMatchObject({ counts: { items: 3, values: 4, files: 0, skipped: 0 }, refusals: [] });
    // Not what was seen: nothing done.
    expect(((await run(note, { items: 2, values: 3, files: 0, skipped: 0 }).expect(409)).body as { message: string }).message).toBe(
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

    const files: DataAction = { kind: "deleteField", type: "bill", field: "scan" };
    expect(await onDisk()).toBe(1);
    const scans = await preview(files);
    expect(scans.counts).toEqual({ items: 1, values: 1, files: 1, skipped: 0 });
    await run(files, scans.counts).expect(200);
    expect(await db.client.appFile.count({ where: { appId } })).toBe(0);
    expect(await onDisk()).toBe(0);

    const token: DataAction = { kind: "deleteField", type: "bill", field: "token" };
    expect(isSealed(((await row("d"))?.mine as { token: unknown }).token)).toBe(true);
    await run(token, (await preview(token)).counts).expect(200);
    expect(await row("d")).toMatchObject({ value: { id: "d" }, mine: {} });

    const app = (await agent.get(`/api/apps/${appId}`).expect(200)).body as AppDetailView;
    expect(app.dataActions.map(({ kind, target, counts }) => ({ kind, target, counts }))).toEqual([
      { kind: "deleteField", target: "bill.token", counts: { items: 1, values: 2, files: 0, skipped: 0 } },
      { kind: "deleteField", target: "bill.scan", counts: { items: 1, values: 1, files: 1, skipped: 0 } },
      { kind: "deleteField", target: "bill.note", counts: { items: 3, values: 4, files: 0, skipped: 0 } },
    ]);
    expect(app.version).toBe(1);
    expect(await db.client.$queryRaw<unknown[]>`SELECT 1 FROM pgboss.job WHERE name = ${QUEUES.events}`).toEqual([]);
    // Empty now, the field goes with a save of the App.
    await agent.put(`/api/apps/${appId}`).send({ source: BILLS.replace("      note: { type: text }\n", "").replace("vat, note, status", "vat, status").replace("[note, scan, token]", "[scan, token]") }).expect(200);
  });

  it("is refused while a pipeline uses what it deletes; a pipeline naming it in what the check can't follow is said", async () => {
    await item("a", { vat: "1", note: "x" });
    await pause();
    expect(messages(await preview({ kind: "deleteField", type: "bill", field: "vat" }))).toEqual([expect.stringMatching(/^Tell vat: /) as string]);
    expect(messages(await preview({ kind: "deleteItems", type: "bill" }))).toEqual(expect.arrayContaining([expect.stringMatching(/^Tell vat: /) as string]));
    expect(await preview({ kind: "deleteField", type: "bill", field: "note" })).toMatchObject({ refusals: [], mentions: ["Notes"] });
    expect(messages(await preview({ kind: "deleteField", type: "bill", field: "id" }))).toEqual(["id is bill's key: delete its items instead"]);
    expect(messages(await preview({ kind: "deleteField", type: "bill", field: "status" }))).toEqual(["status is bill's stage: delete its stage data instead"]);
    expect(messages(await preview({ kind: "deleteField", type: "bill", field: "missing" }))).toEqual(["There is nothing to change"]);
    await agent.post(`/api/apps/${appId}/data/preview`).send({ action: { kind: "deleteItems", type: "nope" } }).expect(404);
    // Its stages, by a pipeline that saves to one.
    await agent.post("/api/pipelines").send({ source: MARK_PAID }).expect(201);
    expect(messages(await preview({ kind: "deleteStages", type: "bill" }))).toEqual(expect.arrayContaining([expect.stringMatching(/^Mark paid: /) as string]));
  });

  // M74-T4c: another App's use of what it deletes is said by the type's title, what people read
  it("is refused while another App's use reads what it deletes, naming the type by its title", async () => {
    await agent.put(`/api/apps/${appId}`).send({ source: BILLS.replace("  bill:\n    key: id\n", "  bill:\n    title: Invoice\n    key: id\n") }).expect(200);
    const ledger = `title: Ledger
uses:
  invoice:
    from: { app: bills, type: bill }
    fields: [vat]
types:
  entry:
    key: id
    fields:
      id: { type: text, required: true }
`;
    await agent.post("/api/apps").send({ source: ledger }).expect(201);
    await item("a", { vat: "1" });
    await pause();
    expect(messages(await preview({ kind: "deleteField", type: "bill", field: "vat" }))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^Ledger: reads its Invoice \(vat\)/) as string]),
    );
  });

  it("a type's items go, with their files; its stage data goes; items move to another stage, a date only where there is none", async () => {
    await item("o1", {}, {}, "old");
    await item("o2", {}, { removedAt: new Date() }, "old");
    await attached("o1", "old");
    await item("a", {}, { stage: "sent", stageDates: { new: "2026-11-01T00:00:00.000Z", sent: "2026-11-02T00:00:00.000Z" } });
    await item("b", {}, { stage: "sent", stageDates: { paid: "2026-11-03T00:00:00.000Z" } });
    await item("c");
    await pause();

    const old: DataAction = { kind: "deleteItems", type: "old" };
    expect((await preview(old)).counts).toEqual({ items: 2, values: 0, files: 1, skipped: 0 });
    await run(old, { items: 2, values: 0, files: 1, skipped: 0 }).expect(200);
    expect(await db.client.dataEntity.count({ where: { appId, type: { acronym: "old" } } })).toBe(0);
    expect([await db.client.appFile.count({ where: { appId } }), await onDisk()]).toEqual([0, 0]);

    const move: DataAction = { kind: "moveStage", type: "bill", from: "sent", to: "paid" };
    expect(await preview(move)).toMatchObject({ target: "bill: sent → paid", counts: { items: 2, values: 2, files: 0, skipped: 0 }, refusals: [] });
    await run(move, { items: 2, values: 2, files: 0, skipped: 0 }).expect(200);
    const [a, b, c] = [await row("a"), await row("b"), await row("c")];
    expect(a).toMatchObject({ stage: "paid", stageDates: { new: "2026-11-01T00:00:00.000Z", sent: "2026-11-02T00:00:00.000Z", paid: expect.any(String) as string } });
    expect(b).toMatchObject({ stage: "paid", stageDates: { paid: "2026-11-03T00:00:00.000Z" } });
    expect(c).toMatchObject({ stage: null });
    expect(messages(await preview({ kind: "moveStage", type: "bill", from: "paid", to: "lost" }))).toEqual(["lost isn't one of bill's stages"]);

    const unstaged: DataAction = { kind: "moveStage", type: "bill", from: null, to: "sent" };
    await run(unstaged, (await preview(unstaged)).counts).expect(200);
    expect(await row("c")).toMatchObject({ stage: "sent" });

    // A page shows the stage: refused, as a save without stages would be, until the page doesn't.
    const stages: DataAction = { kind: "deleteStages", type: "bill" };
    expect(messages(await preview(stages))).toEqual(['Without it, "Bills" would have problems: pages.0.columns.2 bill has no field "status"']);
    await agent.put(`/api/apps/${appId}`).send({ source: BILLS.replace("vat, note, status", "vat, note") }).expect(200);
    expect(await preview(stages)).toMatchObject({ counts: { items: 3, values: 3, files: 0, skipped: 0 }, refusals: [] });
    await run(stages, { items: 3, values: 3, files: 0, skipped: 0 }).expect(200);
    expect(await db.client.dataEntity.findMany({ where: { appId, type: { acronym: "bill" } }, select: { stage: true, stageDates: true } })).toEqual([
      { stage: null, stageDates: {} },
      { stage: null, stageDates: {} },
      { stage: null, stageDates: {} },
    ]);
  });

  it("is refused for what reads what it deletes, not for the App's own rules: a title, a currency, a ref, its only type", async () => {
    const shop = `title: Shop
types:
  product:
    key: id
    titleField: name
    fields:
      id: { type: text, required: true }
      name: { type: text }
      price: { type: money, currency: currency }
      currency: { type: text }
  order:
    key: id
    fields:
      id: { type: text, required: true }
      product: { type: ref, to: product }
`;
    appId = ((await agent.post("/api/apps").send({ source: shop }).expect(201)).body as AppDetailView).appId;
    await item("p1", { name: "Pen", price: 2, currency: "EUR" }, {}, "product");
    await item("o1", { product: "p1" }, {}, "order");
    await pause();
    for (const action of [
      { kind: "deleteField", type: "product", field: "name" },
      { kind: "deleteField", type: "product", field: "currency" },
      { kind: "deleteItems", type: "product" },
      { kind: "deleteItems", type: "order" },
    ] as DataAction[]) {
      const seen = await preview(action);
      expect([action, seen.refusals]).toEqual([action, []]);
      await run(action, seen.counts).expect(200);
    }
    expect(await db.client.dataEntity.count({ where: { appId } })).toBe(0);

    const lone = `title: Lone
types:
  note:
    key: id
    fields:
      id: { type: text, required: true }
`;
    appId = ((await agent.post("/api/apps").send({ source: lone }).expect(201)).body as AppDetailView).appId;
    await item("n1", {}, {}, "note");
    await pause();
    const notes: DataAction = { kind: "deleteItems", type: "note" };
    await run(notes, (await preview(notes)).counts).expect(200);
    expect(await db.client.dataEntity.count({ where: { appId } })).toBe(0);
  });

  it("every item is reached, however many or large: in whole batches, and one larger than a batch by itself", async () => {
    const key = (i: number) => `k${String(i).padStart(4, "0")}`;
    const typeId = await typeIdOf(db.client, appId, "bill");
    await db.client.dataEntity.createMany({ data: Array.from({ length: 1000 }, (_, i) => ({ appId, typeId, key: key(i), value: { id: key(i), note: "n" } })) });
    for (const [i, mb] of [1, 5, 2, 3].entries()) {
      const at = key(996 + i);
      await db.client.dataEntity.update({ where: await itemKey(db.client, appId, "bill", at), data: { value: { id: at, note: "n", raw: "x".repeat(mb * 1_000_000) } } });
    }
    await pause();
    const copy: DataAction = { kind: "copyField", type: "bill", from: "note", to: "vat" };
    const counts = { items: 1000, values: 1000, files: 0, skipped: 0 };
    expect((await preview(copy)).counts).toEqual(counts);
    await run(copy, counts).expect(200);
    expect(await db.client.dataEntity.count({ where: { appId, type: { acronym: "bill" }, value: { path: ["vat"], equals: "n" } } })).toBe(1000);
  });

  it("a field is copied to another, each value to its place, skipping what it can't copy whole; the source stays", async () => {
    appId = ((await agent.post("/api/apps").send({ source: PLACES }).expect(201)).body as AppDetailView).appId;
    await item("a", { city: "Sofia", code: "12" }, { mine: { city: "Varna" } }, "place");
    await item("b", { city: "Ruse", town: "Lom" }, {}, "place");
    await item("c", { code: "012" }, {}, "place");
    await item("d", {}, {}, "place");
    await pause();

    const town: DataAction = { kind: "copyField", type: "place", from: "city", to: "town" };
    const seen = await preview(town);
    expect(seen).toEqual({
      target: "place.city → town",
      counts: { items: 1, values: 2, files: 0, skipped: 1 },
      refusals: [],
      mentions: [],
      skipped: [{ key: "b", reason: "town has a value already" }],
      bytes: 0,
    });
    expect((await row("a", "place"))?.value).toEqual({ id: "a", city: "Sofia", code: "12" });
    await run(town, seen.counts).expect(200);
    expect(await row("a", "place")).toMatchObject({ value: { id: "a", city: "Sofia", code: "12", town: "Sofia" }, mine: { city: "Varna", town: "Varna" } });
    expect((await row("b", "place"))?.value).toEqual({ id: "b", city: "Ruse", town: "Lom" });
    // Run again: it only fills what is still empty.
    expect(await preview(town)).toMatchObject({ counts: { items: 0, skipped: 2 }, refusals: [{ message: "There is nothing to change" }] });

    const count: DataAction = { kind: "copyField", type: "place", from: "code", to: "count" };
    expect(await preview(count)).toMatchObject({
      counts: { items: 1, values: 1, files: 0, skipped: 1 },
      skipped: [{ key: "c", reason: "code would be cut short or changed in count" }],
    });
    await run(count, { items: 1, values: 1, files: 0, skipped: 1 }).expect(200);
    expect((await row("a", "place"))?.value).toMatchObject({ code: "12", count: 12 });
    expect((await row("c", "place"))?.value).toEqual({ id: "c", code: "012" });

    // Plain text into an encrypted field: sealed there, for that item and field.
    const secret: DataAction = { kind: "copyField", type: "place", from: "city", to: "secret" };
    await run(secret, (await preview(secret)).counts).expect(200);
    const sealed = (await row("a", "place")) as unknown as { value: { secret: unknown }; mine: { secret: unknown } };
    expect([isSealed(sealed.value.secret), isSealed(sealed.mine.secret)]).toEqual([true, true]);
    expect((sealed.value.secret as { $sealed: { at: string } }).$sealed.at).toBe(`${appId}/place/a/secret`);

    // To a field only the user sets: the value shown.
    const tip: DataAction = { kind: "copyField", type: "place", from: "city", to: "tip" };
    await run(tip, (await preview(tip)).counts).expect(200);
    expect((await row("a", "place"))?.mine).toMatchObject({ tip: "Varna" });
    expect((await row("b", "place"))?.mine).toEqual({ tip: "Ruse" });

    const refused = async (action: DataAction) => messages(await preview(action));
    expect(await refused({ kind: "copyField", type: "place", from: "secret", to: "code" })).toEqual(["secret is encrypted: Storm can't open its values to copy them"]);
    expect(await refused({ kind: "copyField", type: "place", from: "city", to: "id" })).toEqual(["id is the key: it isn't copied, nor copied to"]);
    expect(await refused({ kind: "copyField", type: "place", from: "city", to: "scan" })).toEqual(["A file is copied only to a file or an image field"]);
    expect(await refused({ kind: "copyField", type: "place", from: "city", to: "zip" })).toEqual(["zip isn't one of its fields: add it to the App, and save it, first"]);

    const app = (await agent.get(`/api/apps/${appId}`).expect(200)).body as AppDetailView;
    expect(app.dataActions.map(({ target, counts }) => `${target} ${counts.items}/${counts.values}/${counts.skipped}`)).toEqual([
      "place.city → tip 2/2/0",
      "place.city → secret 2/3/0",
      "place.code → count 1/1/1",
      "place.city → town 1/2/1",
    ]);
    expect(app.version).toBe(1);
  });

  const upload = async (key: string, field: string, content: Buffer, filename: string) => {
    const file = (await agent.post(`/api/apps/${appId}/files`).field("type", "place").field("field", field).attach("file", content, filename).expect(201)).body as FileRef;
    await agent.put(`/api/apps/${appId}/pages/place/${key}/values`).send({ values: { [field]: file.id } }).expect(200);
    return ((await row(key, "place"))?.mine as unknown as Record<string, FileRef>)[field];
  };

  it("a file copied is a file of its own, for its item, on disk and in its row; one not its item's, or not on disk, is skipped", async () => {
    appId = ((await agent.post("/api/apps").send({ source: PLACES }).expect(201)).body as AppDetailView).appId;
    await item("a", {}, {}, "place");
    await item("b", {}, {}, "place");
    await item("c", {}, {}, "place");
    const attachedA = await upload("a", "scan", PDF, "scan.pdf");
    // b names a's file, which isn't b's; c's is gone from the disk.
    await db.client.dataEntity.update({ where: await itemKey(db.client, appId, "place", "b"), data: { value: { id: "b", scan: { ...attachedA } } } });
    const attachedC = await upload("c", "scan", PDF, "other.pdf");
    await rm(join(documentsDir, (await db.client.appFile.findUniqueOrThrow({ where: { appFileId: attachedC.id } })).path));
    await pause();

    const copy: DataAction = { kind: "copyField", type: "place", from: "scan", to: "copy" };
    const seen = await preview(copy);
    expect(seen).toMatchObject({
      counts: { items: 1, values: 1, files: 1, skipped: 2 },
      skipped: [
        { key: "b", reason: "scan's file isn't its own" },
        { key: "c", reason: "scan's file is gone from the disk" },
      ],
      bytes: PDF.length,
    });
    await db.client.dataEntity.delete({ where: await itemKey(db.client, appId, "place", "c") });
    await db.client.appFile.delete({ where: { appFileId: attachedC.id } });
    const counts = { items: 1, values: 1, files: 1, skipped: 1 };
    expect(await onDisk()).toBe(1);
    await run(copy, counts).expect(200);
    const mine = (await row("a", "place"))?.mine as unknown as { scan: FileRef; copy: FileRef };
    expect(mine.scan).toEqual(attachedA);
    expect(mine.copy).toMatchObject({ name: attachedA.name, mime: attachedA.mime, size: attachedA.size });
    expect(mine.copy.id).not.toBe(attachedA.id);
    const files = await db.client.appFile.findMany({ where: { appId }, orderBy: { field: { acronym: "asc" } }, select: { appFileId: true, field: { select: { acronym: true } }, key: true } });
    expect(files.map(({ field, ...f }) => ({ ...f, field: field.acronym }))).toEqual([
      { appFileId: mine.copy.id, field: "copy", key: "a" },
      { appFileId: attachedA.id, field: "scan", key: "a" },
    ]);
    expect(await onDisk()).toBe(2);
    const stored = await db.client.appFile.findUniqueOrThrow({ where: { appFileId: mine.copy.id } });
    expect(await readFile(join(documentsDir, stored.path))).toEqual(PDF);
    await agent.get(`/api/app-files/${mine.copy.id}`).expect(200);

    // Each file goes with its own value: deleting the copy's leaves the source's.
    const gone: DataAction = { kind: "deleteField", type: "place", field: "copy" };
    await run(gone, (await preview(gone)).counts).expect(200);
    expect(await db.client.appFile.findMany({ where: { appId }, select: { appFileId: true } })).toEqual([{ appFileId: attachedA.id }]);
    expect(await onDisk()).toBe(1);
  });

  it("a copy that fails changes nothing and leaves none of its files on disk", async () => {
    appId = ((await agent.post("/api/apps").send({ source: PLACES }).expect(201)).body as AppDetailView).appId;
    await item("a", {}, {}, "place");
    await item("b", {}, {}, "place");
    await upload("a", "photo", await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 200, g: 120, b: 40 } } }).png().toBuffer(), "a.png");
    // b's photo is a PDF, which only a broken database could hold: its copy fails, after a's is made.
    const pdf = await upload("b", "scan", PDF, "scan.pdf");
    await db.client.dataEntity.update({ where: await itemKey(db.client, appId, "place", "b"), data: { mine: { photo: { ...pdf } } } });
    await pause();
    const before = { disk: await onDisk(), rows: await db.client.appFile.count({ where: { appId } }) };
    expect(before).toEqual({ disk: 3, rows: 2 });

    const copy: DataAction = { kind: "copyField", type: "place", from: "photo", to: "picture" };
    const seen = await preview(copy);
    expect(seen.counts).toEqual({ items: 2, values: 2, files: 2, skipped: 0 });
    await run(copy, seen.counts).expect(500);
    expect({ disk: await onDisk(), rows: await db.client.appFile.count({ where: { appId } }) }).toEqual(before);
    expect((await row("a", "place"))?.mine).not.toHaveProperty("picture");
    expect((await agent.get(`/api/apps/${appId}`).expect(200)).body).toMatchObject({ dataActions: [] });
  });
});
