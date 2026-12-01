import { createPrismaConnection, lockAppShared, lockItems, type PrismaConnection } from "@realentity/storm-db";
import { attachFiles, sweepFiles } from "@realentity/storm-files";
import { JobQueue } from "@realentity/storm-queue";
import { type AppCheckView, type AppDetailView, type AppDraftConflictView, type BundleCheckView, isSealed, type FileRef } from "@realentity/storm-shared";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type request from "supertest";
import { changeValues, storedData } from "../src/apps/app-data";
import { AppFilesService } from "../src/apps/app-files.service";
import { AppsService } from "../src/apps/apps.service";
import { PrismaService } from "../src/database/prisma.service";
import { holding, waiting } from "./support/holding";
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
      scan: { type: file }
      token: { type: text, encrypted: true }
pages:
  - list: Bill
    add: true
  - form: Bill
    fields: [vat, scan, token]
`;
const PDF = Buffer.from("%PDF-1.4\n% a receipt\n%%EOF\n");
const without = (source: string, field: string) => source.replace(new RegExp(`      ${field}: .*\n`), "").replace(new RegExp(`(fields: \\[.*?)\\b${field}(, )?`), "$1").replace(", ]", "]");
/** A field renamed, and its kind when given. */
const renamed = (source: string, field: string, to: string, kind?: string) =>
  source
    .replace(new RegExp(`      ${field}: (.*)\n`), (_, old: string) => `      ${to}: ${kind ?? old}\n`)
    .replace(new RegExp(`(fields: \\[.*?)\\b${field}\\b`), `$1${to}`);
const typeRenamed = (source: string) => source.replace("  Bill:\n", "  Invoice:\n").replace("list: Bill", "list: Invoice").replace("form: Bill", "form: Invoice");

// M72-T7: what a save of an App does to its data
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
  const add = (key: string, value: object = {}, more: object = {}) =>
    db.client.dataEntity.create({ data: { appId, type: "Bill", key, value: { id: key, ...value }, ...more } });
  const rows = (id = appId) => db.client.dataEntity.findMany({ where: { appId: id }, orderBy: { key: "asc" } });
  const files = () => db.client.appFile.findMany({ where: { appId }, orderBy: { dateCreated: "asc" } });
  const upload = async () =>
    (await agent.post(`/api/apps/${appId}/files`).field("type", "Bill").field("field", "scan").attach("file", PDF, "scan.pdf").expect(201)).body as FileRef;
  const setValues = (key: string, values: object) => agent.put(`/api/apps/${appId}/pages/Bill/${key}/values`).send({ values }).expect(200);
  const save = (source: string, answers: object = {}) => agent.put(`/api/apps/${appId}`).send({ source, ...answers });
  const asked = async (source: string, choices: object = {}) => (await save(source, { choices }).expect(409)).body as AppDraftConflictView;
  /** Saved with these choices, and a yes to the lines it then asks about. */
  const agreed = async (source: string, choices: object = {}) => {
    const { losses } = await asked(source, choices);
    expect(losses).not.toEqual([]);
    await save(source, { choices, losses }).expect(200);
    return losses;
  };
  const versions = () => db.client.appVersion.count({ where: { appId } });

  it("a removed field's values and files are deleted with it, only after the yes; another App's stay; no pipeline is told", async () => {
    await add("a", { vat: "1" }, { mine: { vat: "2" } });
    await add("b", {}, { removedAt: new Date() });
    const scan = await upload();
    await setValues("b", { scan: scan.id });
    const other = ((await agent.post("/api/apps").send({ source: BILLS.replace("name: Bills", "name: Others") }).expect(201)).body as AppDetailView).appId;
    await db.client.dataEntity.create({ data: { appId: other, type: "Bill", key: "a", value: { id: "a", vat: "1" } } });
    const seen = (await rows())[0].lastSeenAt;
    const told = jest.spyOn(JobQueue.prototype, "enqueueEvent");

    const source = without(without(BILLS, "vat"), "scan");
    const question = await asked(source);
    expect(question).toEqual({
      message: 'Saving "Bills" changes saved data',
      changedSince: [],
      usedBy: [],
      choices: [],
      losses: ["Bill.vat removed: values of 1 item deleted permanently", "Bill.scan removed: values of 1 item deleted permanently, with 1 file"],
      deletes: true,
    });
    // The designer's check says the same.
    const check = (await agent.post("/api/apps/check").send({ appId, source }).expect(201)).body as AppCheckView;
    expect(check.losses).toEqual(question.losses);
    expect([await onDisk(), (await rows())[0].mine, await versions()]).toEqual([[`${scan.id}.pdf`], { vat: "2" }, 1]);

    await save(source, { losses: question.losses }).expect(200);
    expect((await rows()).map((e) => [e.key, e.value, e.mine])).toEqual([
      ["a", { id: "a" }, {}],
      ["b", { id: "b" }, {}],
    ]);
    expect((await rows())[0].lastSeenAt).toEqual(seen);
    expect([await onDisk(), await files()]).toEqual([[], []]);
    expect((await rows(other))[0].value).toEqual({ id: "a", vat: "1" });
    expect(told).not.toHaveBeenCalled();
  });

  it("a renamed field: asked whether its values move; what wasn't offered, or changed since the yes, is asked about again", async () => {
    await add("a", { vat: "10" });
    await add("b", { vat: "big" });
    const source = renamed(BILLS, "vat", "tax", "{ type: number }");
    const question = await asked(source);
    expect(question).toMatchObject({
      message: "What should happen to this data?",
      losses: [],
      deletes: false,
      choices: [{ id: "Bill.vat", line: "Bill.vat removed: 2 items have a value", to: [{ value: "tax", label: "Bill.tax" }], canDelete: true }],
    });
    expect((await asked(source, { "Bill.vat": "id" })).choices).toHaveLength(1);
    // A yes to lines without the choice they were made by is no yes.
    const { losses } = await asked(source, { "Bill.vat": "tax" });
    expect(losses).toEqual(["Bill.vat → Bill.tax: values of 1 item moved", "Bill.vat → Bill.tax: values of 1 item don't fit, deleted permanently"]);
    await save(source, { losses }).expect(409);
    await save(source, { losses, choices: { "Bill.vat": null } }).expect(409);
    await add("c", { vat: "12" });
    expect(((await save(source, { losses, choices: { "Bill.vat": "tax" } }).expect(409)).body as AppDraftConflictView).losses[0]).toContain("2 items moved");
    expect(await versions()).toBe(1);

    await agreed(source, { "Bill.vat": "tax" });
    expect((await rows()).map((e) => e.value)).toEqual([{ id: "a", tax: 10 }, { id: "b" }, { id: "c", tax: 12 }]);
  });

  it("a file moves with its value, and is still its item's: read, replaced and kept as before", async () => {
    await add("a");
    const scan = await upload();
    await setValues("a", { scan: scan.id });
    expect(await agreed(renamed(BILLS, "scan", "receipt"), { "Bill.scan": "receipt" })).toEqual(["Bill.scan → Bill.receipt: values of 1 item moved"]);
    expect((await rows())[0].mine).toEqual({ receipt: scan });
    expect((await files()).map((f) => [f.appFileId, f.type, f.field, f.key])).toEqual([[scan.id, "Bill", "receipt", "a"]]);
    await agent.get(`/api/app-files/${scan.id}`).expect(200);
    await setValues("a", { receipt: scan.id });
    expect(await onDisk()).toEqual([`${scan.id}.pdf`]);
    await setValues("a", { receipt: null });
    expect([await onDisk(), await files()]).toEqual([[], []]);
  });

  it("a renamed type: its items and files move; encrypted values can't; plain text moved to an encrypted field is sealed there", async () => {
    await add("a", { vat: "plain-secret" }, { stage: "sent", stageDates: { sent: "2026-11-01T00:00:00.000Z" } });
    const scan = await upload();
    await setValues("a", { scan: scan.id, token: "old-secret" });
    const [{ dataEntityId }] = await rows();
    const source = renamed(typeRenamed(BILLS), "vat", "secret", "{ type: text, encrypted: true }");
    expect((await asked(source)).choices.map((c) => c.id)).toEqual(["type Bill"]);
    expect((await asked(source, { "type Bill": "Invoice" })).choices.map((c) => c.id)).toEqual(["Invoice.vat"]);
    expect(await agreed(source, { "type Bill": "Invoice", "Invoice.vat": "secret" })).toEqual([
      "type Bill → Invoice: 1 item moved",
      "Invoice.token: encrypted values of 1 item deleted permanently, as they can't be moved",
      "Invoice.vat → Invoice.secret: values of 1 item moved",
    ]);
    const [row] = await rows();
    expect(row).toMatchObject({ dataEntityId, type: "Invoice", key: "a", stage: "sent", stageDates: { sent: "2026-11-01T00:00:00.000Z" }, mine: { scan } });
    expect(row.mine).not.toHaveProperty("token");
    expect(row.value).toEqual({ id: "a", secret: { $sealed: expect.objectContaining({ at: `${appId}/Invoice/a/secret` }) as unknown } });
    expect(JSON.stringify(row)).not.toContain("plain-secret");
    expect((await files()).map((f) => [f.type, f.field, f.key])).toEqual([["Invoice", "scan", "a"]]);
    await agent.get(`/api/apps/${appId}/pages/Invoice/a`).expect(200);
  });

  it("a removed type's items and files are deleted, and no others", async () => {
    const two = BILLS.replace("pages:\n", "  Tag:\n    key: id\n    fields:\n      id: { type: text }\npages:\n");
    await save(two).expect(200);
    await add("a");
    await db.client.dataEntity.create({ data: { appId, type: "Tag", key: "t", value: { id: "t" } } });
    const scan = await upload();
    await setValues("a", { scan: scan.id });
    const unsaved = await upload();
    expect(await onDisk()).toEqual([`${scan.id}.pdf`, `${unsaved.id}.pdf`].sort());
    const source = "name: Bills\ntypes:\n  Tag:\n    key: id\n    fields:\n      id: { type: text }\n";
    expect(await agreed(source)).toEqual(["type Bill removed: 1 item deleted permanently, with 1 file", "list page of Bill removed", "form of Bill removed"]);
    expect((await rows()).map((e) => [e.type, e.key])).toEqual([["Tag", "t"]]);
    expect([await onDisk(), await files()]).toEqual([[], []]);
  });

  it("a removed stage's items move where the user chooses, never deleted, though no move leads there", async () => {
    await add("a", {}, { stage: "sent", stageDates: { sent: "2026-11-01T00:00:00.000Z" } });
    await add("b", {}, { stage: "paid", stageDates: { sent: "2026-11-01T00:00:00.000Z", paid: "2026-11-02T00:00:00.000Z" } });
    const source = BILLS.replace("[new, sent, paid]", "[new, paid]").replace("{ from: new, to: [sent] }", "{ from: new, to: [paid] }").replace("        - { from: sent, to: [paid] }\n", "");
    const question = await asked(source, { "Bill stage sent": null });
    expect(question.choices).toEqual([expect.objectContaining({ id: "Bill stage sent", canDelete: false })]);
    expect(await agreed(source, { "Bill stage sent": "new" })).toEqual(["Bill stage sent removed: 1 item moved to new; the date 2 items reached it deleted permanently"]);
    expect((await rows()).map((e) => [e.key, e.stage, e.stageDates])).toEqual([
      ["a", "new", { new: expect.any(String) as unknown }],
      ["b", "paid", { paid: "2026-11-02T00:00:00.000Z" }],
    ]);
  });

  it("a field that becomes mine keeps what pipelines wrote, without a question", async () => {
    await add("a", { vat: "10" });
    await save(BILLS.replace("vat: { type: text }", "vat: { type: text, mine: true }")).expect(200);
    expect((await rows())[0]).toMatchObject({ value: { id: "a" }, mine: { vat: "10" } });
  });

  it("a save that fails changes nothing: the App, the items, the files and what is on disk", async () => {
    await add("a", { vat: "10" });
    const scan = await upload();
    await setValues("a", { scan: scan.id });
    const before = { items: await rows(), files: await files() };
    const service = api.app.get(AppFilesService);
    const remove = service.remove.bind(service);
    jest.spyOn(service, "remove").mockImplementationOnce(async (...of) => {
      await remove(...of);
      throw new Error("The connection is gone");
    });
    const source = without(renamed(BILLS, "vat", "tax"), "scan");
    const choices = { "Bill.vat": "tax" };
    const { losses } = await asked(source, choices);
    await save(source, { choices, losses }).expect(500);
    expect({ items: await rows(), files: await files() }).toEqual(before);
    expect([await onDisk(), await versions()]).toEqual([[`${scan.id}.pdf`], 1]);

    await save(source, { choices, losses }).expect(200);
    expect([(await rows())[0].value, await onDisk()]).toEqual([{ id: "a", tax: "10" }, []]);
  });

  it("an import asks the same, and takes the same choices; none of it is saved before", async () => {
    await add("a", { vat: "10" });
    const text = renamed(BILLS, "vat", "tax");
    const post = (body: object) => agent.post("/api/bundles").send({ text, mode: "update", ...body });
    expect(((await agent.post("/api/bundles/check").send({ text }).expect(201)).body as BundleCheckView).losses).toEqual([
      "Bill.vat removed: 1 item has a value; Save asks whether to move these values to Bill.tax, or delete them",
    ]);
    expect(((await post({}).expect(409)).body as AppDraftConflictView).choices).toHaveLength(1);
    const choices = { "Bill.vat": "tax" };
    const { losses } = (await post({ choices }).expect(409)).body as AppDraftConflictView;
    expect(await versions()).toBe(1);
    await post({ choices, losses }).expect(201);
    expect((await rows())[0].value).toEqual({ id: "a", tax: "10" });
  });

  it("a save, an import's too, has 10 minutes: the first transaction's limit counts", async () => {
    const begun = jest.spyOn(api.app.get(PrismaService), "transaction");
    const limits = () => begun.mock.calls.splice(0).map(([, limit]) => limit)[0];
    const longer = (n: number) => BILLS.replace("vat: { type: text }", `vat: { type: text, label: "VAT ${n}" }`);
    await save(longer(1)).expect(200);
    expect(limits()).toBe(600_000);
    await agent.post("/api/bundles").send({ text: longer(2), mode: "update" }).expect(201);
    expect(limits()).toBe(600_000);
    await agent.delete(`/api/apps/${appId}`).expect((answer) => expect(answer.status).toBeLessThan(300));
    expect(limits()).toBe(600_000);
  });

  it("many items are changed in batches, all of them", async () => {
    await db.client.dataEntity.createMany({
      data: Array.from({ length: 1203 }, (_, i) => ({ appId, type: "Bill", key: `k${i}`, value: { id: `k${i}`, vat: `"${i}" \\ 'è' 日本` } })),
    });
    expect(await agreed(renamed(BILLS, "vat", "tax"), { "Bill.vat": "tax" })).toEqual(["Bill.vat → Bill.tax: values of 1203 items moved"]);
    const all = await rows();
    expect(all).toHaveLength(1203);
    expect(all.every((e) => (e.value as { tax: string }).tax === `"${e.key.slice(1)}" \\ 'è' 日本` && !("vat" in (e.value as object)))).toBe(true);
  });

  it("whole batches, and an encrypted field's: every value is sealed, and they are counted before it stops being encrypted", async () => {
    await db.client.dataEntity.createMany({
      data: Array.from({ length: 1000 }, (_, i) => ({
        appId,
        type: "Bill",
        key: `k${i}`,
        value: { id: `k${i}`, ...(i % 2 === 0 ? { vat: `plain ${i}` } : {}) },
        mine: i % 2 === 0 ? {} : { vat: `plain ${i}` },
        stage: "sent",
      })),
    });
    const sealed = BILLS.replace("vat: { type: text }", "vat: { type: text, encrypted: true }");
    await save(sealed).expect(200);
    const all = await rows();
    expect(all.filter((e) => isSealed((e.value as { vat?: unknown }).vat) !== isSealed((e.mine as { vat?: unknown }).vat))).toHaveLength(1000);
    expect(JSON.stringify(all)).not.toContain("plain");
    expect(all.every((e) => e.stage === "sent" && (e.value as { id: string }).id === e.key)).toBe(true);

    expect(((await save(BILLS).expect(409)).body as { message: string }).message).toContain("Bill.vat holds 1000 encrypted values");
  });

  it("large items are read a few at a time, one larger than a batch by itself, and all are changed", async () => {
    const sizes = [1, 1_500_000, 1_500_000, 1_500_000, 6_000_000, 1, 1];
    for (const [i, size] of sizes.entries()) await add(`k${i}`, { vat: "x".repeat(size) });
    const read: string[][] = [];
    for await (const batch of storedData(db.client, appId).batches("Bill")) read.push(batch.map((item) => item.key).sort());
    expect(read).toEqual([["k0", "k1", "k2"], ["k3"], ["k4"], ["k5", "k6"]]);
    await agreed(renamed(BILLS, "vat", "tax"), { "Bill.vat": "tax" });
    expect((await rows()).map((e) => (e.value as { tax: string }).tax.length)).toEqual(sizes);
  });

  it("what was written doesn't stay in memory", async () => {
    // Made in the database, so only the writes are sent to it: 40 of 3 MB.
    await db.client.$executeRaw`
      INSERT INTO "DataEntities" ("dataEntityId", "appId", "type", "key", "value")
      SELECT gen_random_uuid(), ${appId}::uuid, 'Bill', 'k' || n, jsonb_build_object('vat', repeat('x', 3000000)) FROM generate_series(1, 40) AS n`;
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const used = () => {
      collect();
      return process.memoryUsage().heapUsed / 1_000_000;
    };
    const before = used();
    await db.client.$transaction((tx) => changeValues(tx, appId, "Bill", ({ value, mine }) => ({ value: { ...value, seen: true }, mine })), { timeout: 60_000 });
    expect(used() - before).toBeLessThan(60);
    expect((await rows()).every((e) => (e.value as { seen?: boolean }).seen)).toBe(true);
  });

  it("a type moved in batches: those changed on the way and those that aren't, each once, with their files", async () => {
    await db.client.dataEntity.createMany({
      data: Array.from({ length: 1001 }, (_, i) => ({ appId, type: "Bill", key: `k${i}`, value: { id: `k${i}`, ...(i % 3 === 0 ? { vat: `${i}` } : {}) } })),
    });
    const scan = await upload();
    await setValues("k1", { scan: scan.id });
    expect(await agreed(renamed(typeRenamed(BILLS), "vat", "tax"), { "type Bill": "Invoice", "Invoice.vat": "tax" })).toEqual([
      "type Bill → Invoice: 1001 items moved",
      "Invoice.vat → Invoice.tax: values of 334 items moved",
    ]);
    const all = await rows();
    expect(all).toHaveLength(1001);
    expect(all.every((e) => e.type === "Invoice" && !("vat" in (e.value as object)))).toBe(true);
    expect(all.filter((e) => (e.value as { tax?: string }).tax === e.key.slice(1))).toHaveLength(334);
    expect((await files()).map((f) => [f.type, f.field, f.key])).toEqual([["Invoice", "scan", "k1"]]);
  });

  it("data that isn't as it was when the question was made: nothing is saved", async () => {
    await db.client.dataEntity.createMany({
      data: Array.from({ length: 600 }, (_, i) => ({ appId, type: "Bill", key: `k${String(i).padStart(3, "0")}`, value: { id: `k${i}`, vat: "10" } })),
    });
    const source = renamed(BILLS, "vat", "tax");
    const choices = { "Bill.vat": "tax" };
    const { losses } = await asked(source, choices);
    const before = await rows();
    // Nothing can while the items are locked, so this is done by the save itself: with the first batch, one of the next goes.
    await db.client.$executeRawUnsafe(`CREATE FUNCTION test_gone() RETURNS trigger AS $$ BEGIN DELETE FROM "DataEntities" WHERE "key" = 'k599'; RETURN NULL; END $$ LANGUAGE plpgsql`);
    try {
      await db.client.$executeRawUnsafe(`CREATE TRIGGER test_gone AFTER UPDATE ON "DataEntities" FOR EACH STATEMENT EXECUTE FUNCTION test_gone()`);
      const refused = await save(source, { choices, losses }).expect(409);
      expect((refused.body as { message: string }).message).toBe("The App's data was changed during the save. Nothing was saved: try again");
    } finally {
      await db.client.$executeRawUnsafe(`DROP FUNCTION test_gone() CASCADE`);
    }
    expect([await rows(), await versions()]).toEqual([before, 1]);
    await save(source, { choices, losses }).expect(200);
  });

  describe("uploads no one has", () => {
    const old = (id: string) => db.client.appFile.update({ where: { appFileId: id }, data: { dateCreated: new Date(Date.now() - 48 * 3_600_000) } });

    it("one a save is attaching is neither swept nor waited for; the others go", async () => {
      await add("a");
      const [used, unused] = [await upload(), await upload()];
      await old(used.id);
      await old(unused.id);
      const attaching = await holding(db.client, (tx) =>
        attachFiles(tx, { appId, type: "Bill", key: "a" }, { scan: used.id }, ["scan"], () => {
          throw new Error("refused");
        }),
      );
      await sweepFiles(db.client, documentsDir, appId);
      await attaching.letGo();
      expect((await files()).map((f) => [f.appFileId, f.key])).toEqual([[used.id, "a"]]);
      expect(await onDisk()).toEqual([`${used.id}.pdf`]);
      await sweepFiles(db.client, documentsDir, appId);
      expect(await onDisk()).toEqual([`${used.id}.pdf`]);
    });

    it("one swept, or taken by another item, while a save was about to attach it is refused, not lost", async () => {
      const file = await upload();
      const taking = await holding(db.client, (tx) => tx.appFile.update({ where: { appFileId: file.id }, data: { key: "b" } }));
      await add("a");
      const saving = agent.put(`/api/apps/${appId}/pages/Bill/a/values`).send({ values: { scan: file.id } }).then((r) => r);
      await waiting(db.client);
      await taking.letGo();
      expect((await saving).status).toBe(400);
      expect((await files()).map((f) => f.key)).toEqual(["b"]);
    });
  });

  describe("an App deleted", () => {
    it("waits for a change of its data; its files leave the disk only once it is deleted", async () => {
      await add("a");
      const scan = await upload();
      await setValues("a", { scan: scan.id });
      const change = await holding(db.client, async (tx) => {
        await lockAppShared(tx, appId, 5_000);
        await lockItems(tx, appId, ["Bill"], ["a"]);
      });
      const deleting = agent.delete(`/api/apps/${appId}`).then((r) => r);
      await waiting(db.client);
      expect(await onDisk()).toEqual([`${scan.id}.pdf`]);
      await change.letGo();
      expect((await deleting).status).toBe(204);
      expect([await onDisk(), await db.client.appFile.count(), await rows()]).toEqual([[], 0, []]);
    });

    it("a deletion that fails leaves the App, its files, and, uninstalled, its pipelines", async () => {
      const pipeline = `name: Add bills\napp: Bills\nsteps:\n  - id: save\n    type: data.save\n    with:\n      type: Bill\n      items:\n        - { id: x }\n`;
      await agent.post("/api/pipelines").send({ source: pipeline }).expect(201);
      await add("a");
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
