import { KeyRing, seal } from "@realentity/storm-crypto";
import { createPrismaConnection, NEWEST_MIGRATION, type PrismaConnection } from "@realentity/storm-db";
import { JobQueue, QUEUES } from "@realentity/storm-queue";
import { type SelfCheckResult } from "@realentity/storm-shared";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SELF_CHECK_MAX_AGE_HOURS, SelfCheck, type SelfCheckOptions } from "../src/health/self-check";
import { createVersion } from "./support/test-steps";

const LATER = `title: Later
steps:
  - id: save
    type: data.history
    with: { items: [{ url: "https://shop.test/a", price: 1 }], collection: prices, key: url, value: price }
`;

const ring = (key: Buffer): KeyRing => new KeyRing(new Map([[1, key]]), 1);

// M79-T1: the self-check's server checks, against the test database and its queue. The database is shared with the other
// files: what they leave (their credentials, jobs, schedules) may show in a row, so each test looks at what it made.
describe("the self-check of the server", () => {
  let db: PrismaConnection;
  let queue: JobQueue;
  let userId: string;
  let root: string;
  let folders: { artifactsDir: string; documentsDir: string };
  const key = randomBytes(32);

  beforeAll(async () => {
    db = createPrismaConnection();
    queue = await JobQueue.start({ connectionString: process.env.DATABASE_URL!, role: "worker" });
    userId = (await db.client.user.create({ data: { email: `self-check-${randomUUID()}@storm.test` } })).userId;
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "storm-self-check-"));
    folders = { artifactsDir: join(root, "artifacts"), documentsDir: join(root, "documents") };
    await mkdir(folders.artifactsDir);
    await mkdir(join(folders.documentsDir, "app-files"), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await db.client.healthCheck.deleteMany({ where: { source: "SELF" } });
    await db.client.credential.deleteMany({ where: { userId } });
    await db.client.scheduledStart.deleteMany({ where: { userId } });
    await db.client.pipeline.deleteMany({ where: { userId } });
    await queue.boss.unschedule(QUEUES.selfCheck).catch(() => undefined);
  });

  afterAll(async () => {
    await db.client.user.delete({ where: { userId } });
    await queue.stop();
    await db.close();
  });

  const check = (options: SelfCheckOptions = {}, keys = ring(key)) =>
    new SelfCheck(db.client, keys, queue, folders, { version: "9.9.9", systemSchedules: [], ...options });
  const row = (results: SelfCheckResult[], name: string) => {
    const found = results.find((r) => r.name === name);
    if (!found) throw new Error(`no row "${name}" in ${results.map((r) => r.name).join(", ")}`);
    return found;
  };

  it("says the version and that the database has this version's newest migration", async () => {
    const results = await check().run();
    expect(row(results, "Version and database")).toEqual({
      name: "Version and database",
      level: "ok",
      detail: `Storm 9.9.9, the database migrated (${NEWEST_MIGRATION})`,
    });
    expect(row(results, "Time")).toMatchObject({ level: "ok", detail: `${Intl.DateTimeFormat().resolvedOptions().timeZone}; the clocks agree` });
  });

  it("writes a row per check, and removes a row of a thing no longer checked", async () => {
    await db.client.healthCheck.create({
      data: { name: "Gone", source: "SELF", ok: false, detail: "", reportedAt: new Date(), maxAgeHours: 13 },
    });
    await db.client.healthCheck.create({ data: { name: "backup", ok: true, detail: "Backup finished OK", reportedAt: new Date(), maxAgeHours: 26 } });
    const now = new Date();
    const results = await check().run(now);

    const rows = await db.client.healthCheck.findMany({ where: { source: "SELF" }, orderBy: { name: "asc" } });
    expect(rows.map((r) => r.name)).toEqual(["Data folders", "Queue", "Schedules", "Secrets", "Time", "Version and database"]);
    expect(results.map((r) => r.name).sort()).toEqual(rows.map((r) => r.name));
    const version = rows.find((r) => r.name === "Version and database")!;
    expect(version).toMatchObject({ ok: true, warning: false, advice: "", maxAgeHours: SELF_CHECK_MAX_AGE_HOURS, reportedAt: now });
    // The server's own reports stay.
    expect(await db.client.healthCheck.findUnique({ where: { name: "backup" } })).toMatchObject({ source: "HOST" });
    await db.client.healthCheck.delete({ where: { name: "backup" } });
  });

  it("a data folder it can't write to fails, saying what to do", async () => {
    // Under a file: no folder can be made there.
    await writeFile(join(root, "a-file"), "");
    folders = { ...folders, artifactsDir: join(root, "a-file", "artifacts") };
    const folder = row(await check().run(), "Data folders");
    expect(folder).toMatchObject({ level: "failed" });
    expect(folder.advice).toContain("uid 1000");
    expect(folder.detail).toBe(`Can't write to run files (${folders.artifactsDir})`);
    expect(row(await check().run(), "Data folders").level).toBe("failed");
    const saved = await db.client.healthCheck.findUniqueOrThrow({ where: { name: "Data folders" } });
    expect(saved).toMatchObject({ ok: false, warning: false });
    expect(saved.advice).toContain("docs/self-hosting.md");
  });

  it("a data folder not there yet is made, as Storm's stores make it", async () => {
    folders = { ...folders, artifactsDir: join(root, "not-yet", "artifacts") };
    expect(row(await check().run(), "Data folders").level).toBe("ok");
    expect(await readdir(folders.artifactsDir)).toEqual([]);
  });

  it("the documents are only read: a read-only documents folder, as the worker's under Docker, is fine", async () => {
    // A read-only mount: chmod stands in (where it takes, as in CI; Windows keeps a folder writable).
    await chmod(folders.documentsDir, 0o555);
    try {
      expect(row(await check().run(), "Data folders")).toEqual({
        name: "Data folders",
        level: "ok",
        detail: "run files, App files: writable; documents: readable",
      });
    } finally {
      await chmod(folders.documentsDir, 0o755);
    }
  });

  it("a documents folder it can't read fails; one not there yet is fine and isn't made", async () => {
    await rm(folders.documentsDir, { recursive: true });
    await writeFile(folders.documentsDir, "");
    expect(row(await check().run(), "Data folders")).toMatchObject({ level: "failed", detail: `Can't read documents (${folders.documentsDir})` });

    await rm(folders.documentsDir);
    expect(row(await check().run(), "Data folders")).toEqual({ name: "Data folders", level: "ok", detail: "run files: writable" });
    expect(await readdir(root)).toEqual(["artifacts"]);
  });

  it("the data folders it can write to are fine, and it leaves nothing in them", async () => {
    expect(row(await check().run(), "Data folders")).toEqual({
      name: "Data folders",
      level: "ok",
      detail: "run files, App files: writable; documents: readable",
    });
    for (const dir of [folders.artifactsDir, folders.documentsDir, join(folders.documentsDir, "app-files")]) {
      expect((await readdir(dir)).filter((name) => name.startsWith(".self-check-"))).toEqual([]);
    }
  });

  it("a secret that doesn't open with this key fails, by its name only", async () => {
    const credentialId = randomUUID();
    const name = `site-${credentialId.slice(0, 8)}`;
    await db.client.credential.create({
      data: { credentialId, userId, name, allowedHosts: ["example.com"], kind: "PASSWORD", username: "me", ...seal(ring(key), credentialId, "made-up-secret") },
    });

    const right = row(await check().run(), "Secrets");
    // Others' credentials (sealed with other keys by other test files) may fail; this one doesn't.
    if (right.level === "ok") expect(right.detail).toContain(name);
    else expect(right.detail).not.toContain(name);

    const wrong = row(await check({}, ring(randomBytes(32))).run(), "Secrets");
    expect(wrong).toMatchObject({ level: "failed" });
    expect(wrong.advice).toContain("ENCRYPTION_KEY");
    expect(wrong.detail).toContain(name);
    expect(wrong.detail).not.toContain("made-up-secret");
  });

  it("a job that failed today is worth a look, with the queue it is in", async () => {
    const jobId = await queue.boss.send(QUEUES.learning, { proposalId: randomUUID() }, { retryLimit: 0 });
    await queue.boss.fail(QUEUES.learning, jobId!, new Error("made up"));
    const jobs = row(await check().run(), "Queue");
    expect(jobs).toMatchObject({ level: "warning" });
    expect(jobs.advice).toContain("logs worker");
    expect(jobs.detail).toMatch(new RegExp(`failed in the last 24 hours: .*${QUEUES.learning} \\d+`));
    await queue.boss.deleteJob(QUEUES.learning, jobId!);
  });

  it("Storm's own schedule missing, and a later start overdue, are worth a look", async () => {
    const options = { systemSchedules: [QUEUES.selfCheck] };
    expect(row(await check(options).run(), "Schedules").detail).toContain("Storm's own not set: self-check");
    await queue.boss.schedule(QUEUES.selfCheck, "0 */6 * * *");
    expect(row(await check(options).run(), "Schedules").detail).not.toContain("Storm's own not set");

    const versionId = await createVersion(db.client, userId, LATER);
    const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
    await db.client.scheduledStart.create({ data: { userId, pipelineId, data: {}, fireAt: new Date(Date.now() - 60 * 60_000) } });
    const late = row(await check(options).run(), "Schedules");
    expect(late).toMatchObject({ level: "warning" });
    expect(late.advice).toContain("restart worker");
    expect(late.detail).toMatch(/\d+ later starts? \(flow\.later\) over 15 minutes late/);
  });
});
