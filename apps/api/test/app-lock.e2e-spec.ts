import { ANY_OWNER, AppBusyError, createPrismaConnection, lockAppAlone, lockAppShared, lockItems, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { JobQueue } from "@realentity/storm-queue";
import { type AppDetailView, type AppSaveRefusal, type FileRef } from "@realentity/storm-shared";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type request from "supertest";
import { AppFilesService } from "../src/apps/app-files.service";
import { holding, waiting } from "./support/holding";
import { createTestApp, type TestApp } from "./support/test-app";
import { itemKey, typeIdOf } from "./support/type-ids";

const NOTE = "      note: { type: text, mine: true }\n";
const PAPERS = `title: Papers
types:
  paper:
    key: title
    fields:
      title: { type: text, required: true }
      receipt: { type: file }
${NOTE}pages:
  - list: paper
    add: true
  - form: paper
    fields: [receipt, note]
`;
const NO_NOTE = PAPERS.replace(NOTE, "").replace("[receipt, note]", "[receipt]");
const NO_RECEIPT = PAPERS.replace("      receipt: { type: file }\n", "").replace("[receipt, note]", "[note]");
const RENAMED = PAPERS.replace("  paper:\n", "  sheet:\n").replace("list: paper", "list: sheet").replace("form: paper", "form: sheet");
const withIcon = (source: string) => source.replace("types:\n", "icon: book\ntypes:\n");

const PDF = Buffer.from("%PDF-1.4\n% a receipt\n%%EOF\n");

// M72-T7: an App's saves and the changes of its data, one at a time
describe("an App saved while its data changes", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let documentsDir: string;
  let appId: string;

  beforeAll(async () => {
    documentsDir = await mkdtemp(join(tmpdir(), "storm-api-app-lock-"));
    process.env.DOCUMENTS_DIR = documentsDir;
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    appId = ((await agent.post("/api/apps").send({ source: PAPERS }).expect(201)).body as AppDetailView).appId;
    await db.client.dataEntity.create({ data: { appId, typeId: await typeIdOf(db.client, appId, "paper"), key: "One", value: { title: "One" } } });
    oneKey = await itemKey(db.client, appId, "paper", "One");
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.client.dataRecord.deleteMany();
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

  let oneKey: Awaited<ReturnType<typeof itemKey>>;
  const ONE = () => oneKey;
  const one = () => db.client.dataEntity.findUniqueOrThrow({ where: ONE() });
  const onDisk = async () => (await readdir(join(documentsDir, "app-files")).catch(() => [])).length;
  const alone = (tx: Prisma.TransactionClient) => lockAppAlone(tx, appId, 5_000);
  const shared = (tx: Prisma.TransactionClient) => lockAppShared(tx, appId, 5_000);
  /** Sent now: supertest sends a request only once it is waited for. */
  const sent = (call: request.Test): Promise<request.Response> => call.then((response) => response);
  const setValues = (values: object) => sent(agent.put(`/api/apps/${appId}/pages/paper/One/values`).send({ values }));
  const upload = () => sent(agent.post(`/api/apps/${appId}/files`).field("type", "paper").field("field", "receipt").attach("file", PDF, "receipt.pdf"));
  const saveApp = (source: string) => sent(agent.put(`/api/apps/${appId}`).send({ source }));
  /** In the middle of a save of the App as this. */
  const saving = (source: string) =>
    holding(db.client, async (tx) => {
      await alone(tx);
      const version = await tx.appVersion.create({ data: { appId, version: 2, definition: {}, source } });
      await tx.app.update({ where: { appId }, data: { currentVersionId: version.appVersionId } });
    });

  it("an edit waits for a save of the App, then is checked by the new version", async () => {
    const save = await saving(NO_NOTE);
    const edit = setValues({ note: "Mine" });
    await waiting(db.client);
    await save.letGo();
    expect((await edit).status).toBe(400);
    expect((await one()).mine).toEqual({});
  });

  it("adding an item, deleting one and moving a list into a type wait too, and read the App after", async () => {
    const { userId } = await db.client.app.findUniqueOrThrow({ where: { appId } });
    await db.client.dataRecord.create({ data: { userId, collection: "papers", key: "Two", value: { title: "Two" } } });
    const save = await saving(RENAMED);
    const changes = [
      sent(agent.post(`/api/apps/${appId}/pages/paper`).send({ values: { title: "Three" } })),
      sent(agent.delete(`/api/apps/${appId}/pages/paper/One`)),
      sent(agent.post(`/api/apps/${appId}/import`).send({ collection: "papers", type: "paper" })),
    ];
    await waiting(db.client, 3);
    await save.letGo();
    expect((await Promise.all(changes)).map((r) => r.status)).toEqual([404, 404, 409]);
    expect((await db.client.dataEntity.findMany({ where: { appId } })).map((e) => e.key)).toEqual(["One"]);
  });

  it("a save of the App waits for a change of its data, and is checked with the data after it", async () => {
    const change = await holding(db.client, async (tx) => {
      await shared(tx);
      await tx.dataEntity.update({ where: ONE(), data: { mine: { note: "Mine" } } });
    });
    const save = saveApp(NO_NOTE);
    await waiting(db.client);
    await change.letGo();
    const response = await save;
    expect(response.status).toBe(409);
    expect((response.body as AppSaveRefusal).errors).toEqual([{ path: "paper.note", message: "can't be removed: 1 item has a value" }]);
    expect(await db.client.appVersion.count({ where: { appId } })).toBe(1);
  });

  it("a field added from the data is added to the App as it is after the save it waited for", async () => {
    for (const key of ["Two", "Three"]) await db.client.dataEntity.create({ data: { appId, typeId: await typeIdOf(db.client, appId, "paper"), key, value: { title: key, shop: "Northwind" } } });
    const save = await saving(withIcon(PAPERS));
    const add = sent(agent.post(`/api/apps/${appId}/drift`).send({ type: "paper", field: "shop" }));
    await waiting(db.client);
    await save.letGo();
    const added = (await add).body as AppDetailView;
    expect([added.version, added.icon, added.definition.types.paper.fields.shop.type]).toEqual([3, "book", "text"]);
  });

  it("changes of the data run beside each other; another App's, and what isn't the data, never wait", async () => {
    const named = PAPERS.replace("title: Papers", "title: Others");
    const other = ((await agent.post("/api/apps").send({ source: named }).expect(201)).body as AppDetailView).appId;
    const change = await holding(db.client, shared);
    expect((await setValues({ note: "Beside" })).status).toBe(200);
    await change.letGo();

    const save = await holding(db.client, alone);
    await agent.put(`/api/apps/${other}`).send({ source: withIcon(named) }).expect(200);
    await agent.put(`/api/apps/${appId}/pinned`).send({ pinned: true }).expect(204);
    await agent.get(`/api/apps/${appId}`).expect(200);
    await save.letGo();
  });

  it("a save of the App comes before the changes asked for after it", async () => {
    const order: string[] = [];
    const first = await holding(db.client, shared);
    const queued = (name: string, lock: (tx: Prisma.TransactionClient) => Promise<void>) =>
      db.client.$transaction(async (tx) => {
        await lock(tx);
        order.push(name);
      });
    const save = queued("save", alone);
    await waiting(db.client, 1);
    const change = queued("change", shared);
    await waiting(db.client, 2);
    expect(order).toEqual([]);
    await first.letGo();
    await Promise.all([save, change]);
    expect(order).toEqual(["save", "change"]);
  });

  // M72-T7e: it changes none, and what it looks for is the same before and after.
  it("a save of the App doesn't wait for what changes an item without the App's lock, as key rotation does, nor undoes it", async () => {
    const rotation = await holding(db.client, (tx) => tx.dataEntity.update({ where: ONE(), data: { mine: { note: "As it is now" } } }));
    expect((await saveApp(withIcon(PAPERS))).status).toBe(200);
    expect((await saveApp(PAPERS.replace("receipt: { type: file }", "receipt: { type: image }").replace("[receipt, note]", "[note, receipt]"))).status).toBe(200);
    await rotation.letGo();
    expect((await one()).mine).toEqual({ note: "As it is now" });
  });

  it("an edit is made on the one before it, not over it", async () => {
    const first = await holding(db.client, async (tx) => {
      await shared(tx);
      await lockItems(tx, ANY_OWNER, [await typeIdOf(tx, appId, "paper")], ["One"]);
      await tx.dataEntity.update({ where: ONE(), data: { mine: { other: "First" } } });
    });
    const second = setValues({ note: "Second" });
    await waiting(db.client);
    await first.letGo();
    expect((await second).status).toBe(200);
    expect((await one()).mine).toEqual({ other: "First", note: "Second" });
  });

  it("a wait that is too long is given up, with nothing changed; a lock goes with its transaction", async () => {
    const save = await holding(db.client, alone);
    await expect(db.client.$transaction((tx) => lockAppShared(tx, appId, 100))).rejects.toThrow(AppBusyError);
    await expect(db.client.$transaction((tx) => lockAppAlone(tx, appId, 100))).rejects.toThrow(AppBusyError);
    await save.letGo();
    const item = await holding(db.client, async (tx) => lockItems(tx, ANY_OWNER, [await typeIdOf(tx, appId, "paper")]));
    const tooLong = db.client.$transaction(async (tx) => {
      await lockAppShared(tx, appId, 100);
      await lockItems(tx, ANY_OWNER, [await typeIdOf(tx, appId, "paper")], ["One"]);
    });
    await expect(tooLong).rejects.toThrow(AppBusyError);
    await item.letGo();
    await db.client.$transaction((tx) => lockAppAlone(tx, appId, 100));
  });

  it("pipelines are told of an edit once others can read it, and never of one that failed", async () => {
    const seen: unknown[] = [];
    jest.spyOn(JobQueue.prototype, "enqueueEvent").mockImplementation(async () => {
      seen.push((await one()).mine);
    });
    expect((await setValues({ note: "Told" })).status).toBe(200);
    expect(seen).toEqual([{ note: "Told" }]);
    jest.spyOn(AppFilesService.prototype, "release").mockRejectedValueOnce(new Error("The connection is gone"));
    expect((await setValues({ note: "Lost" })).status).toBe(500);
    expect(seen).toHaveLength(1);
    expect((await one()).mine).toEqual({ note: "Told" });
  });

  it("a file replaced by an edit that fails stays, its row and on disk; it goes once one is saved", async () => {
    const first = (await upload()).body as FileRef;
    expect((await setValues({ receipt: first.id })).status).toBe(200);
    const second = (await upload()).body as FileRef;
    expect(await onDisk()).toBe(2);
    const files = api.app.get(AppFilesService);
    const release = files.release.bind(files);
    jest.spyOn(files, "release").mockImplementationOnce(async (...args) => {
      await release(...args);
      throw new Error("The connection is gone");
    });
    expect((await setValues({ receipt: second.id })).status).toBe(500);
    expect((await one()).mine).toMatchObject({ receipt: { id: first.id } });
    const rows = await db.client.appFile.findMany({ where: { appId }, orderBy: { dateCreated: "asc" } });
    expect(rows.map((r) => [r.appFileId, r.key])).toEqual([
      [first.id, "One"],
      [second.id, null],
    ]);
    expect(await onDisk()).toBe(2);

    expect((await setValues({ receipt: second.id })).status).toBe(200);
    expect((await db.client.appFile.findMany({ where: { appId } })).map((f) => f.appFileId)).toEqual([second.id]);
    expect(await onDisk()).toBe(1);
  });

  it("what isn't a file's id is refused as such, not as a failed save", async () => {
    for (const receipt of ["nope", randomUUID()]) expect((await setValues({ receipt })).status).toBe(400);
  });

  it("an upload whose field went meanwhile is refused, and leaves nothing on disk", async () => {
    const save = await saving(NO_RECEIPT);
    const uploading = upload();
    await waiting(db.client);
    expect(await onDisk()).toBe(1);
    await save.letGo();
    expect((await uploading).status).toBe(400);
    expect(await onDisk()).toBe(0);
    expect(await db.client.appFile.count({ where: { appId } })).toBe(0);
  });
});
