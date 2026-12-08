import { ANY_OWNER, appTypes, createPrismaConnection, lockAppShared, lockItems, type PrismaConnection } from "@realentity/storm-db";
import { attachFiles, sweepFiles } from "@realentity/storm-files";
import { JobQueue } from "@realentity/storm-queue";
import { type AppCheckView, type AppDetailView, type AppSaveRefusal, type BundleCheckView, type FileRef } from "@realentity/storm-shared";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type request from "supertest";
import { AppsService } from "../src/apps/apps.service";
import { PrismaService } from "../src/database/prisma.service";
import { holding, waiting } from "./support/holding";
import { createTestApp, type TestApp } from "./support/test-app";
import { typeIdOf } from "./support/type-ids";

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
        - { from: sent, to: [paid] }
    fields:
      id: { type: text, required: true }
      vat: { type: text }
      scan: { type: file }
      token: { type: text, encrypted: true }
pages:
  - list: bill
    add: true
  - form: bill
    fields: [vat, scan, token]
`;
const PDF = Buffer.from("%PDF-1.4\n% a receipt\n%%EOF\n");
const without = (source: string, field: string) => source.replace(new RegExp(`      ${field}: .*\n`), "").replace(new RegExp(`(fields: \\[.*?)\\b${field}(, )?`), "$1").replace(", ]", "]");
const add = (source: string, field: string) => source.replace("      id: {", `      ${field}\n      id: {`);

// M72-T7e: a save of an App never changes its data
describe("an App saved, and its data with it", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let documentsDir: string;
  let appId: string;

  beforeAll(async () => {
    documentsDir = await mkdtemp(join(tmpdir(), "storm-api-app-data-"));
    process.env.DOCUMENTS_DIR = documentsDir;
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    appId = ((await agent.post("/api/apps").send({ source: BILLS }).expect(201)).body as AppDetailView).appId;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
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

  const onDisk = async () => (await readdir(join(documentsDir, "app-files")).catch(() => [])).sort();
  const item = async (key: string, value: object = {}, more: object = {}) =>
    db.client.dataEntity.create({ data: { appId, typeId: await typeIdOf(db.client, appId, "bill"), key, value: { id: key, ...value }, ...more } });
  const rows = (id = appId) => db.client.dataEntity.findMany({ where: { appId: id }, orderBy: { key: "asc" } });
  const files = () => db.client.appFile.findMany({ where: { appId }, orderBy: { dateCreated: "asc" } });
  const upload = async () =>
    (await agent.post(`/api/apps/${appId}/files`).field("type", "bill").field("field", "scan").attach("file", PDF, "scan.pdf").expect(201)).body as FileRef;
  const setValues = (key: string, values: object) => agent.put(`/api/apps/${appId}/pages/bill/${key}/values`).send({ values }).expect(200);
  const save = (source: string) => agent.put(`/api/apps/${appId}`).send({ source });
  /** All that a save could change, of every App, when an item was last seen too, and what is on disk. */
  const data = async () => ({
    items: await db.client.dataEntity.findMany({ orderBy: { dataEntityId: "asc" } }),
    files: await db.client.appFile.findMany({ orderBy: { appFileId: "asc" } }),
    disk: await onDisk(),
  });
  const saved = async () => [await db.client.appVersion.count(), await db.client.appSavePoint.count()];
  /** Refused for these reasons, as its check says, with nothing saved or changed. */
  const refused = async (source: string, reasons: string[]) => {
    const [before, versions] = [await data(), await saved()];
    const refusal = (await save(source).expect(409)).body as AppSaveRefusal;
    expect(refusal.message).toBe('The data saved in "Bills" doesn\'t allow this change');
    expect(refusal.errors.map((e) => `${e.path} ${e.message}`)).toEqual(reasons);
    const check = (await agent.post("/api/apps/check").send({ appId, source }).expect(201)).body as AppCheckView;
    expect([check.ok, check.data]).toEqual([false, refusal.errors]);
    expect([await data(), await saved()]).toEqual([before, versions]);
  };

  it("one the data doesn't allow is refused with every reason, as its check says, and nothing changes; no pipeline is told", async () => {
    await item("a", { vat: "1" }, { mine: { vat: "2" } });
    await item("b", {}, { stage: "sent", stageDates: { sent: "2026-11-01T00:00:00.000Z" }, removedAt: new Date() });
    const scan = await upload();
    await setValues("b", { scan: scan.id, token: "secret" });
    const other = ((await agent.post("/api/apps").send({ source: BILLS.replace("title: Bills", "title: Others") }).expect(201)).body as AppDetailView).appId;
    await db.client.dataEntity.create({ data: { appId: other, typeId: await typeIdOf(db.client, other, "bill"), key: "a", value: { id: "a", vat: "1" } } });
    const told = jest.spyOn(JobQueue.prototype, "enqueueEvent");

    const has = "1 item has a value";
    await refused(without(without(BILLS, "vat"), "scan"), [`bill.vat can't be removed: ${has}`, `bill.scan can't be removed: ${has}`]);
    await refused(BILLS.replace("vat: { type: text }", "vat: { type: text, encrypted: true }"), [`bill.vat can't change like this: ${has}. Add a new field instead`]);
    await refused(BILLS.replace("{ type: text, encrypted: true }", "{ type: text }"), [`bill.token can't change like this: ${has}. Add a new field instead`]);
    await refused(BILLS.replace("  bill:\n", "  invoice:\n").replace("list: bill", "list: invoice").replace("form: bill", "form: invoice"), [
      "bill can't be removed: it has 2 items",
    ]);
    await refused(BILLS.replace("[new, sent, paid]", "[new, paid]").replace("{ from: new, to: [sent] }", "{ from: new, to: [paid] }").replace("        - { from: sent, to: [paid] }\n", ""), [
      "bill stage sent can't be removed: 1 item is in it",
    ]);
    expect(told).not.toHaveBeenCalled();
  });

  it("one it allows changes none of it: fields added, others without data removed, a label, a new stage", async () => {
    await item("a", { old: { kept: ["as", "it", "came"] }, city: null }, { mine: {}, stage: "paid", stageDates: { sent: "2026-11-01T00:00:00.000Z" } });
    await item("b", { count: "12" }, { removedAt: new Date() });
    const scan = await upload();
    await setValues("a", { scan: scan.id, token: "secret" });
    await upload();
    const before = await data();
    const told = jest.spyOn(JobQueue.prototype, "enqueueEvent");
    let source = add(without(BILLS, "vat"), "count: { type: number }").replace("scan: { type: file }", "scan: { type: file, label: Receipt }");
    source = source.replace("[new, sent, paid]", "[new, paid, late]").replace("{ from: new, to: [sent] }", "{ from: new, to: [paid] }").replace("{ from: sent, to: [paid] }", "{ from: paid, to: [late] }");
    expect(((await save(source).expect(200)).body as AppDetailView).version).toBe(2);
    expect(await data()).toEqual(before);
    expect(told).not.toHaveBeenCalled();
  });

  // M72-T7d: both were lost, and nothing said so.
  it("a new nested field leaves what a pipeline saved where its holder would be", async () => {
    await item("a", { vat: "10", address: "1 Main Street" });
    const before = await data();
    await refused(add(without(BILLS, "vat"), "address.city: { type: text }"), ["bill.vat can't be removed: 1 item has a value"]);
    await save(add(BILLS, "address.city: { type: text }")).expect(200);
    expect(await data()).toEqual(before);
  });

  // M74-T5b1: a file is its field's (by id): the field removed, its files go, even one its item names elsewhere; the
  // items stay as they were, and the bytes are swept from disk later.
  it("a file field without a value may go, and its files with it; the items stay as they were", async () => {
    await item("a");
    const scan = await upload();
    await setValues("a", { scan: scan.id });
    await db.client.dataEntity.updateMany({ where: { appId, key: "a" }, data: { value: { id: "a", copy: { ...scan } } } });
    await setValues("a", { scan: null });
    const before = await data();
    expect([before.files.length, before.disk]).toEqual([1, [`${scan.id}.pdf`]]);
    await save(without(BILLS, "scan")).expect(200);
    expect(await data()).toEqual({ ...before, files: [] });
    await agent.get(`/api/app-files/${scan.id}`).expect(404);
  });

  it("an import is checked the same: a problem of its App, none of the file saved; a copy isn't about that data", async () => {
    await item("a", { vat: "1" });
    const pipeline = "title: Add bills\napp: bills\nsteps:\n  - id: save\n    type: data.save\n    with:\n      type: bill\n      items:\n        - { id: x }\n";
    const text = `${without(BILLS, "vat")}---\n${pipeline}`;
    const [before, versions] = [await data(), await saved()];
    const check = async (mode: string) => (await agent.post("/api/bundles/check").send({ text, mode }).expect(201)).body as BundleCheckView;
    const update = await check("update");
    expect([update.ok, update.items[0].errors]).toEqual([false, [{ path: "bill.vat", message: "can't be removed: 1 item has a value" }]]);
    await agent.post("/api/bundles").send({ text, mode: "update" }).expect(400);
    expect([await data(), await saved(), await db.client.pipeline.count()]).toEqual([before, versions, 0]);

    // Data added since the check: refused by the save itself.
    await db.client.dataEntity.deleteMany();
    expect((await check("update")).ok).toBe(true);
    const apps = api.app.get(AppsService);
    const late = apps.save.bind(apps);
    jest.spyOn(apps, "save").mockImplementationOnce(async (...args) => {
      await db.client.dataEntity.create({ data: { appId, typeId: await typeIdOf(db.client, appId, "bill"), key: "b", value: { id: "b", vat: "2" } } });
      return late(...args);
    });
    const refusal = (await agent.post("/api/bundles").send({ text, mode: "update" }).expect(409)).body as AppSaveRefusal;
    expect(refusal.errors).toEqual([{ path: "bill.vat", message: "can't be removed: 1 item has a value" }]);
    expect([await saved(), await db.client.pipeline.count()]).toEqual([versions, 0]);

    expect((await check("copy")).ok).toBe(true);
    await agent.post("/api/bundles").send({ text, mode: "copy" }).expect(201);
    expect((await db.client.dataEntity.findMany()).map((e) => [e.appId, e.key])).toEqual([[appId, "b"]]);
  });

  it("answers to the questions a save asked before are refused, not taken as a yes", async () => {
    await item("a", { vat: "1" });
    const before = await data();
    const source = without(BILLS, "vat");
    const losses = ["bill.vat removed: values of 1 item deleted permanently"];
    for (const answers of [{ losses }, { choices: { "bill.vat": null } }]) await agent.put(`/api/apps/${appId}`).send({ source, ...answers }).expect(400);
    expect(await data()).toEqual(before);
  });

  it("a save, an import's too, has 10 minutes: the first transaction's limit counts", async () => {
    const limits: (number | undefined)[] = [];
    const prisma = api.app.get(PrismaService);
    const transaction = prisma.transaction.bind(prisma);
    jest.spyOn(prisma, "transaction").mockImplementation((work, limitMs) => {
      limits.push(limitMs);
      return transaction(work, limitMs);
    });
    await save(without(BILLS, "vat")).expect(200);
    await agent.post("/api/bundles").send({ text: BILLS, mode: "update" }).expect(201);
    expect(limits[0]).toBe(600_000);
    expect(limits.filter((limit) => limit !== 600_000)).toEqual([]);
  });

  it("every item is looked at, however many or large: in whole batches, and one larger than a batch by itself", async () => {
    const key = (i: number) => `k${String(i).padStart(4, "0")}`;
    const typeId = await typeIdOf(db.client, appId, "bill");
    await db.client.dataEntity.createMany({ data: Array.from({ length: 1000 }, (_, i) => ({ appId, typeId, key: key(i), value: { id: key(i) } })) });
    await save(without(BILLS, "vat")).expect(200);
    await save(BILLS).expect(200);

    const { id } = { id: (await rows())[999].dataEntityId };
    await db.client.dataEntity.update({ where: { dataEntityId: id }, data: { value: { id: key(999), vat: "1" } } });
    await refused(without(BILLS, "vat"), ["bill.vat can't be removed: 1 item has a value"]);
    await db.client.dataEntity.updateMany({ where: { appId, key: { lt: key(501) } }, data: { mine: { vat: "2" } } });
    await refused(without(BILLS, "vat"), ["bill.vat can't be removed: 502 items have a value"]);

    await db.client.dataEntity.deleteMany();
    for (const [i, mb] of [1, 5, 2, 3].entries()) await item(key(i), { raw: "x".repeat(mb * 1_000_000), vat: i === 1 ? "" : "1" });
    await refused(without(BILLS, "vat"), ["bill.vat can't be removed: 3 items have a value"]);
  });

  describe("uploads no one has", () => {
    const old = (id: string) => db.client.appFile.update({ where: { appFileId: id }, data: { dateCreated: new Date(Date.now() - 48 * 3_600_000) } });

    it("one a save is attaching is neither swept nor waited for; the others go", async () => {
      await item("a");
      const [used, unused] = [await upload(), await upload()];
      await old(used.id);
      await old(unused.id);
      const ids = await appTypes.ids(db.client, ANY_OWNER, { kind: "app", id: appId });
      const attaching = await holding(db.client, (tx) =>
        attachFiles(tx, ANY_OWNER, { ids, type: "bill", key: "a" }, { scan: used.id }, ["scan"], () => {
          throw new Error("refused");
        }),
      );
      await sweepFiles(db.client, ANY_OWNER, documentsDir, appId);
      await attaching.letGo();
      expect((await files()).map((f) => [f.appFileId, f.key])).toEqual([[used.id, "a"]]);
      expect(await onDisk()).toEqual([`${used.id}.pdf`]);
      await sweepFiles(db.client, ANY_OWNER, documentsDir, appId);
      expect(await onDisk()).toEqual([`${used.id}.pdf`]);
    });

    it("one swept, or taken by another item, while a save was about to attach it is refused, not lost", async () => {
      const file = await upload();
      const taking = await holding(db.client, (tx) => tx.appFile.update({ where: { appFileId: file.id }, data: { key: "b" } }));
      await item("a");
      const saving = agent.put(`/api/apps/${appId}/pages/bill/a/values`).send({ values: { scan: file.id } }).then((r) => r);
      await waiting(db.client);
      await taking.letGo();
      expect((await saving).status).toBe(400);
      expect((await files()).map((f) => f.key)).toEqual(["b"]);
    });
  });

  describe("an App deleted", () => {
    it("waits for a change of its data; its files leave the disk only once it is deleted", async () => {
      await item("a");
      const scan = await upload();
      await setValues("a", { scan: scan.id });
      const change = await holding(db.client, async (tx) => {
        await lockAppShared(tx, appId, 5_000);
        await lockItems(tx, ANY_OWNER, [await typeIdOf(tx, appId, "bill")], ["a"]);
      });
      const deleting = agent.delete(`/api/apps/${appId}`).then((r) => r);
      await waiting(db.client);
      expect(await onDisk()).toEqual([`${scan.id}.pdf`]);
      await change.letGo();
      expect((await deleting).status).toBe(204);
      expect([await onDisk(), await db.client.appFile.count(), await rows()]).toEqual([[], 0, []]);
    });

    it("a deletion that fails leaves the App, its files, and, uninstalled, its pipelines", async () => {
      const pipeline = `title: Add bills\napp: bills\nsteps:\n  - id: save\n    type: data.save\n    with:\n      type: bill\n      items:\n        - { id: x }\n`;
      await agent.post("/api/pipelines").send({ source: pipeline }).expect(201);
      await item("a");
      const scan = await upload();
      await setValues("a", { scan: scan.id });
      const apps = api.app.get(AppsService);
      const remove = apps.remove.bind(apps);
      jest.spyOn(apps, "remove").mockImplementationOnce(async (...args) => {
        await remove(...args);
        throw new Error("The connection is gone");
      });
      await agent.post(`/api/apps/${appId}/uninstall`).expect(500);
      expect([await db.client.app.count(), await db.client.pipeline.count(), await onDisk(), (await rows()).length]).toEqual([1, 1, [`${scan.id}.pdf`], 1]);
      await agent.post(`/api/apps/${appId}/uninstall`).expect(204);
      expect([await db.client.app.count(), await db.client.pipeline.count(), await onDisk()]).toEqual([0, 0, []]);
    });
  });
});
