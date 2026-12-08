import { KeyRing, openField } from "@realentity/storm-crypto";
import { ANY_OWNER, createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { recordFile, storeFile } from "@realentity/storm-files";
import { acronymFromTitle, isSealed, type SealedValue } from "@realentity/storm-shared";
import { defaultCatalog } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { CredentialVault } from "../src/secrets/credential-vault";
import { SaveStep } from "../src/steps/data-steps";
import { pdfWithText } from "./support/pdf";
import { fieldIdOf, itemKey, keepTypes, placeOf } from "./support/type-ids";

jest.setTimeout(60_000);

const CASES = `
title: Cases
types:
  case:
    key: id
    fields:
      id: { type: text, required: true }
      title: { type: text, required: true }
      notes: { type: longtext }
      due: { type: date }
      amount: { type: number }
      kind: { type: enum, values: [bug, idea] }
      token: { type: text, encrypted: true }
      report: { type: file }
      reported_on: { type: date }
      assignee.full_name: { type: text }
`;

type Saved = { saved: number; invalid: { key: string | null; saved: boolean; problems: string[] }[] };

// M72-T7e: what data.save doesn't give stays, by one rule for every kind of value; null clears, and "" clears text
describe("data.save over what pipelines wrote before", () => {
  const catalog = defaultCatalog();
  const keys = new KeyRing(new Map([[1, randomBytes(32)]]), 1);
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  let root: string;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    root = await mkdtemp(join(tmpdir(), "storm-worker-save-values-"));
  });

  beforeEach(async () => {
    const app = await db.client.app.create({ data: { userId, name: "Cases", acronym: acronymFromTitle("Cases")! } });
    const version = await db.client.appVersion.create({ data: { appId: app.appId, version: 1, definition: {}, source: CASES } });
    await db.client.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(db.client, app.appId);
    appId = app.appId;
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });

  const context = (): StepContext => ({
    runId: randomUUID(),
    userId,
    pipelineId: randomUUID(),
    stepId: "s",
    stepKey: "save",
    itemIndex: null,
    dryRun: false,
    app: "cases",
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
  });
  const save = (items: Record<string, unknown>[]) =>
    new SaveStep(db.client, root, new CredentialVault(db.client, keys)).execute(
      catalog.get("data.save")!.input.parse({ type: "case", items }),
      context(),
    ) as Promise<Saved>;
  const value = async (key = "c1") =>
    (await db.client.dataEntity.findUniqueOrThrow({ where: await itemKey(db.client, appId, "case", key) })).value as Record<string, unknown>;
  const kept = async () => recordFile(db.client, ANY_OWNER, await placeOf(db.client, appId, "case", "report"), await storeFile(root, pdfWithText("Report"), "report.pdf", "file"));
  const onDisk = async () => (await readdir(join(root, "app-files")).catch(() => [])).length;

  const whole = async () => {
    const report = await kept();
    await save([{ id: "c1", title: "Login fails", notes: "Since Monday", due: "2026-12-10", amount: 3, kind: "bug", token: "s3cret", report, extra: "a" }]);
    return report;
  };

  it("keeps every field the item doesn't give, of every kind; what the type doesn't define is the item's", async () => {
    const report = await whole();
    const before = await value();
    expect(await save([{ id: "c1", other: "b" }])).toMatchObject({ saved: 1, invalid: [] });
    const after = await value();
    expect(after).toEqual({ ...before, extra: undefined, other: "b" });
    expect(after).not.toHaveProperty("extra");
    expect(after.token).toEqual(before.token);
    expect(openField(keys, after.token as SealedValue)).toBe("s3cret");
    expect(after.report).toEqual(report);
    expect(await db.client.appFile.findUnique({ where: { appFileId: report.id } })).toMatchObject({ key: "c1" });
  });

  it("null clears a field of any kind, a file and an encrypted value too; the file goes, from disk as well", async () => {
    const report = await whole();
    const files = await onDisk();
    await save([{ id: "c1", notes: null, due: null, amount: null, kind: null, token: null, report: null }]);
    expect(await value()).toEqual({ id: "c1", title: "Login fails", extra: undefined });
    expect(await db.client.appFile.findUnique({ where: { appFileId: report.id } })).toBeNull();
    expect(await onDisk()).toBe(files - 1);
  });

  it('"" clears text, and leaves any other kind as it was, without a word', async () => {
    const report = await whole();
    const before = await value();
    expect(await save([{ id: "c1", notes: "", due: "", amount: "", kind: "", report: "" }])).toMatchObject({ invalid: [] });
    const after = await value();
    expect(after).not.toHaveProperty("notes");
    expect(after).toMatchObject({ due: "2026-12-10", amount: 3, kind: "bug", report });
    expect(after.token).toEqual(before.token);
    await save([{ id: "c1", token: "" }]);
    expect(await value()).not.toHaveProperty("token");
  });

  it("a value of another kind leaves the one there, and is said; so does a file that isn't this field's", async () => {
    const report = await whole();
    // A field the type had once.
    await fieldIdOf(db.client, appId, "case", "other");
    const other = await recordFile(db.client, ANY_OWNER, await placeOf(db.client, appId, "case", "other"), await storeFile(root, pdfWithText("Other"), "other.pdf", "file"));
    const result = await save([{ id: "c1", due: "soon", amount: "a lot", kind: "question", report: other }]);
    expect(result.invalid).toEqual([
      { key: "c1", saved: true, problems: ["due isn't a date (2026-11-03)", "amount isn't a number", "kind isn't one of bug, idea"] },
      { key: "c1", saved: true, problems: ["report isn't a file file.keep kept for case.report"] },
    ]);
    expect(await value()).toMatchObject({ due: "2026-12-10", amount: 3, kind: "bug", report });
  });

  it("a required field is never cleared; a new entity without it isn't saved", async () => {
    await whole();
    await save([{ id: "c1", title: null }]);
    await save([{ id: "c1", title: "" }]);
    expect(await value()).toMatchObject({ title: "Login fails" });
    expect(await save([{ id: "c2", notes: "no title" }])).toMatchObject({ saved: 0, invalid: [{ key: null, saved: false, problems: ["title is missing"] }] });
  });

  // M74-T4b2: an item's keys fill the fields of exactly those names; one of another shape fills nothing, kept as it
  // came, and where it would be a field's the problem says to map it first
  it("matches an item's keys to the fields exactly; a key of another shape fills nothing, and is said", async () => {
    await whole();
    const result = await save([{ id: "c1", title: "Login fails", reportedOn: "2026-12-01", assignee: { fullName: "Ana" } }]);
    expect(result).toMatchObject({ saved: 1 });
    expect(result.invalid).toEqual([
      {
        key: "c1",
        saved: true,
        problems: [
          `reported_on isn't given: the item has "reportedOn"; map it to reported_on before the save (data.map)`,
          `assignee.full_name isn't given: the item has "assignee.fullName"; map it to assignee.full_name before the save (data.map)`,
        ],
      },
    ]);
    const after = await value();
    expect(after).toMatchObject({ reportedOn: "2026-12-01", assignee: { fullName: "Ana" } });
    expect(after).not.toHaveProperty("reported_on");
    // Mapped, it is taken; what was kept under the other key is the item's as it came, so it stays until a save drops it.
    expect(await save([{ id: "c1", title: "Login fails", reported_on: "2026-12-02", assignee: { full_name: "Ana" } }])).toMatchObject({ invalid: [] });
    expect(await value()).toMatchObject({ reported_on: "2026-12-02", assignee: { full_name: "Ana" } });
  });

  it("an item whose key is only under another shape isn't saved, and says which key to map", async () => {
    expect(await save([{ ID: "c9", title: "Lost" }])).toMatchObject({
      saved: 0,
      invalid: [{ key: null, saved: false, problems: [`id isn't given: the item has "ID"; map it to id before the save (data.map)`] }],
    });
    expect(await db.client.dataEntity.count({ where: { appId, type: { acronym: "case" } } })).toBe(0);
  });

  it("an item given twice in one save: the second over the first, each value sealed and attached", async () => {
    const report = await kept();
    await save([
      { id: "c1", title: "Login fails", token: "s3cret", report },
      { id: "c1", notes: "Again" },
    ]);
    const after = await value();
    expect(after).toMatchObject({ title: "Login fails", notes: "Again", report });
    expect(isSealed(after.token)).toBe(true);
    expect(openField(keys, after.token as SealedValue)).toBe("s3cret");
  });
});
