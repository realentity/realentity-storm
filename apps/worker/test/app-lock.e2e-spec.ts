import { acronymFromTitle } from "@realentity/storm-shared";
import { ANY_OWNER, createPrismaConnection, lockAppAlone, lockAppShared, lockItems, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { recordFile, storeFile } from "@realentity/storm-files";
import { defaultCatalog } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MailConnector } from "../src/mail/mail-connector";
import { NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { AppFileStore, FileKeepStep } from "../src/steps/app-file-steps";
import { SaveStep } from "../src/steps/data-steps";
import { holding, waiting } from "./support/holding";
import { itemKey, keepTypes, placeOf, typeIdOf } from "./support/type-ids";

jest.setTimeout(60_000);

const PAPERS = `title: Papers
types:
  paper:
    key: title
    fields:
      title: { type: text, required: true }
      shop: { type: text }
      receipt: { type: file }
pages:
  - list: paper
    add: true
  - form: paper
    fields: [receipt]
`;
const RENAMED = PAPERS.replace("  paper:\n", "  sheet:\n").replace("list: paper", "list: sheet").replace("form: paper", "form: sheet");
const NO_RECEIPT = PAPERS.slice(0, PAPERS.indexOf("      receipt:"));

const PDF = Buffer.from("%PDF-1.4\n% a receipt\n%%EOF\n");

// M72-T7: a pipeline's data.save and file.keep, and a save of their App or an edit, one at a time
describe("data.save while its App or its items change", () => {
  const catalog = defaultCatalog();
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  let root: string;
  let told: { key: unknown; saved: unknown }[];

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "storm-worker-app-lock-"));
    told = [];
    const app = await db.client.app.create({ data: { userId, name: "Papers", acronym: acronymFromTitle("Papers")! } });
    appId = app.appId;
    const version = await db.client.appVersion.create({ data: { appId, version: 1, definition: {}, source: PAPERS } });
    await db.client.app.update({ where: { appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(db.client, appId);
    await db.client.dataEntity.create({ data: { appId, typeId: await typeIdOf(db.client, appId, "paper"), key: "One", value: { title: "One" } } });
    oneKey = await itemKey(db.client, appId, "paper", "One");
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
    await rm(root, { recursive: true, force: true });
  });

  afterAll(() => db.close());

  let oneKey: Awaited<ReturnType<typeof itemKey>>;
  const ONE = () => oneKey;
  const one = () => db.client.dataEntity.findUniqueOrThrow({ where: ONE() });
  const onDisk = async () => (await readdir(join(root, "app-files")).catch(() => [])).length;
  const kept = async (name: string) => recordFile(db.client, ANY_OWNER, await placeOf(db.client, appId, "paper", "receipt"), await storeFile(root, PDF, name, "file"));
  const context = (): StepContext => ({
    runId: randomUUID(),
    userId,
    pipelineId: randomUUID(),
    stepId: "s",
    stepKey: "save",
    itemIndex: null,
    dryRun: false,
    app: "papers",
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
    // What others can read when the App's pipelines are told.
    emit: async (_event, data) => {
      const key = String(data.key);
      told.push({ key, saved: (await db.client.dataEntity.findUnique({ where: await itemKey(db.client, appId, "paper", key) }))?.value });
    },
  });
  const save = (items: Record<string, unknown>[], more: object = {}) =>
    new SaveStep(db.client, root).execute(catalog.get("data.save")!.input.parse({ type: "paper", items, ...more }), context()) as Promise<{
      saved: number;
      invalid: { problems: string[] }[];
    }>;
  /** In the middle of a save of the App as this. */
  const saving = (source: string) =>
    holding(db.client, async (tx) => {
      await lockAppAlone(tx, appId, 5_000);
      const version = await tx.appVersion.create({ data: { appId, version: 2, definition: {}, source } });
      await tx.app.update({ where: { appId }, data: { currentVersionId: version.appVersionId } });
      await keepTypes(tx, appId);
    });
  /** In the middle of an edit of the item. */
  const editing = (edit: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
    holding(db.client, async (tx) => {
      await lockAppShared(tx, appId, 5_000);
      await lockItems(tx, ANY_OWNER, [await typeIdOf(tx, appId, "paper")], ["One"]);
      await edit(tx);
    });

  it("waits for a save of the App, then saves by the new version: nothing into a type that is gone", async () => {
    const saved = await saving(RENAMED);
    const step = save([{ title: "Two" }]);
    const refused = expect(step).rejects.toThrow('"Papers" has no type "paper"');
    await waiting(db.client);
    await saved.letGo();
    await refused;
    expect((await db.client.dataEntity.findMany({ where: { appId } })).map((e) => e.key)).toEqual(["One"]);
    expect(told).toEqual([]);
  });

  it("as many as run at once can wait together: the database still answers others, and then all are saved", async () => {
    const saved = await saving(PAPERS);
    const steps = ["Two", "Three", "Four"].map((title) => save([{ title }]));
    await waiting(db.client, steps.length);
    // Each keeps a connection while it waits: the runner, the heartbeat and the other steps need one too.
    await Promise.all(Array.from({ length: 4 }, () => db.client.run.count()));
    await saved.letGo();
    expect((await Promise.all(steps)).map((s) => s.saved)).toEqual([1, 1, 1]);
    expect(await db.client.dataEntity.count({ where: { appId } })).toBe(4);
  });

  it("a save of the App waits for it, and reads what it saved", async () => {
    // Held up at an item another change has, so it keeps the App's lock.
    const edit = await holding(db.client, async (tx) => lockItems(tx, ANY_OWNER, [await typeIdOf(tx, appId, "paper")], ["One"]));
    const step = save([{ title: "One", shop: "Northwind" }]);
    await waiting(db.client);
    const app = db.client.$transaction(
      async (tx) => {
        await lockAppAlone(tx, appId, 10_000);
        return (await tx.dataEntity.findUniqueOrThrow({ where: ONE() })).value;
      },
      { timeout: 20_000 },
    );
    await waiting(db.client, 2);
    await edit.letGo();
    expect((await step).saved).toBe(1);
    expect(await app).toEqual({ title: "One", shop: "Northwind" });
  });

  it("runs beside other changes of the App's data, and tells pipelines once others can read it", async () => {
    const other = await holding(db.client, (tx) => lockAppShared(tx, appId, 5_000));
    await save([{ title: "Two", shop: "Northwind" }]);
    expect(told).toEqual([{ key: "Two", saved: { title: "Two", shop: "Northwind" } }]);
    await other.letGo();
  });

  it.each([false, true])("never removes a file an edit adds meanwhile (complete: %s)", async (complete) => {
    const file = await kept("mine.pdf");
    const edit = await editing(async (tx) => {
      await tx.appFile.update({ where: { appFileId: file.id }, data: { key: "One" } });
      await tx.dataEntity.update({ where: ONE(), data: { mine: { receipt: { ...file } } } });
    });
    // A list that is complete is refused for a type added by hand.
    if (complete) {
      const version = await db.client.appVersion.findFirstOrThrow({ where: { appId } });
      await db.client.appVersion.update({ where: { appVersionId: version.appVersionId }, data: { source: PAPERS.slice(0, PAPERS.indexOf("pages:")) } });
    }
    const step = save([{ title: "One", shop: "Northwind" }], { complete });
    await waiting(db.client);
    await edit.letGo();
    await step;
    expect((await one()).mine).toEqual({ receipt: file });
    expect((await db.client.appFile.findMany({ where: { appId } })).map((f) => f.appFileId)).toEqual([file.id]);
    expect(await onDisk()).toBe(1);
  });

  it("one that fails changes nothing: the items, the files, what pipelines are told", async () => {
    const first = await kept("first.pdf");
    await save([{ title: "One", receipt: first }]);
    const second = await kept("second.pdf");
    told = [];
    // PostgreSQL's text holds no NUL: the second item fails, after the first one's file is attached.
    await expect(save([{ title: "One", receipt: second }, { title: "Two", shop: "a\u0000b" }])).rejects.toThrow();
    expect((await one()).value).toEqual({ title: "One", receipt: first });
    const rows = await db.client.appFile.findMany({ where: { appId }, orderBy: { dateCreated: "asc" } });
    expect(rows.map((r) => [r.appFileId, r.key])).toEqual([
      [first.id, "One"],
      [second.id, null],
    ]);
    expect([await onDisk(), told]).toEqual([2, []]);

    await save([{ title: "One", receipt: second }]);
    expect((await db.client.appFile.findMany({ where: { appId } })).map((f) => f.appFileId)).toEqual([second.id]);
    expect(await onDisk()).toBe(1);
  });

  it("says what isn't a kept file, and saves the rest", async () => {
    const result = await save([
      { title: "One", receipt: { id: "nope" } },
      { title: "Two", receipt: { id: randomUUID() } },
    ]);
    expect(result.saved).toBe(2);
    expect(result.invalid.flatMap((i) => i.problems)).toHaveLength(2);
    expect(await db.client.dataEntity.count({ where: { appId } })).toBe(2);
  });

  it("file.keep keeps nothing for a field that went meanwhile", async () => {
    const mail = { attachments: () => Promise.resolve([{ filename: "receipt.pdf", mime: "application/pdf", content: PDF }]) } as unknown as MailConnector;
    const message = { uid: 1, attachments: [{ filename: "receipt.pdf" }] };
    const app = await saving(NO_RECEIPT);
    const step = new FileKeepStep(db.client, new AppFileStore(root), mail).execute(
      { type: "paper", field: "receipt", mailbox: "INBOX", message, max: 5 },
      context(),
    );
    const refused = expect(step).rejects.toThrow("paper.receipt isn't a file or an image");
    await waiting(db.client);
    expect(await onDisk()).toBe(1);
    await app.letGo();
    await refused;
    expect([await onDisk(), await db.client.appFile.count({ where: { appId } })]).toEqual([0, 0]);
  });
});
