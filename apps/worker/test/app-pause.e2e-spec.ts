import { KeyRing } from "@realentity/storm-crypto";
import { AppPausedError, createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { JobQueue, QUEUES, type EventJob } from "@realentity/storm-queue";
import { acronymFromTitle, AppDefinitionSchema } from "@realentity/storm-shared";
import { defaultCatalog } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { seal } from "@realentity/storm-crypto";
import { JobHandlers } from "../src/jobs/job-handlers";
import { LaterStarts } from "../src/runner/later";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { Triggers } from "../src/runner/triggers";
import { SaveStep } from "../src/steps/data-steps";
import { catalog, Counting, createVersion } from "./support/test-steps";

jest.setTimeout(60_000);

const SHELF = `
name: Shelf
types:
  Book:
    key: isbn
    fields:
      isbn: { type: text, required: true }
      title: { type: text }
`;

const pipeline = (name: string, trigger: string, app = "app: Shelf\n") =>
  `name: ${name}\n${app}trigger: ${trigger}\nsteps:\n  - id: note\n    type: test.note\n    with: { text: "x" }\n`;

// M72-T7e: a paused App: none of its pipelines starts, however triggered; only runs from before change its data
describe("a paused App in the worker", () => {
  let db: PrismaConnection;
  let userId: string;
  let queue: JobQueue;
  let runner: PipelineRunner;
  let triggers: Triggers;
  let handlers: JobHandlers;
  let later: LaterStarts;
  let appId: string;
  const keys = KeyRing.fromEnv(process.env);
  const shelf = AppDefinitionSchema.parse({ name: "Shelf", types: { Book: { key: "isbn", fields: { isbn: { type: "text", required: true }, title: { type: "text" } } } } });

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    queue = await JobQueue.start({ connectionString: process.env.DATABASE_URL!, role: "worker" });
  });

  beforeEach(async () => {
    runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([new Counting("test.note", () => ({ text: "x" }))]));
    later = new LaterStarts(db.client, queue);
    triggers = new Triggers(db.client, runner, queue, keys, later);
    handlers = new JobHandlers(db.client, runner, queue, undefined, undefined, undefined, undefined, { triggers });
    const app = await db.client.app.create({ data: { userId, name: "Shelf", acronym: acronymFromTitle("Shelf")! } });
    const version = await db.client.appVersion.create({ data: { appId: app.appId, version: 1, definition: {}, source: SHELF } });
    await db.client.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
    appId = app.appId;
    for (const name of Object.values(QUEUES)) await queue.boss.deleteAllJobs(name);
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await queue.stop();
    await db.close();
  });

  /** The pipeline the run.finished triggers follow, by id. */
  const searchId = randomUUID();
  /**
   * Saved and on; the App and the pipeline it follows by id as the api saves them (M39; M72-T10: one bound to none
   * follows none), or only by their names, as before.
   */
  async function enabled(source: string, byId = true): Promise<{ versionId: string; pipelineId: string }> {
    const versionId = await createVersion(db.client, userId, source, undefined, source.includes("app: Shelf") ? { app: shelf } : {});
    if (byId && source.includes("app: Shelf")) {
      await db.client
        .$executeRaw`UPDATE "PipelineVersions" SET definition = definition || ${JSON.stringify({ refs: { appId, pipelines: { Search: searchId } } })}::jsonb WHERE "pipelineVersionId" = ${versionId}::uuid`;
    }
    const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
    await db.client.pipeline.update({ where: { pipelineId }, data: { enabled: true } });
    return { versionId, pipelineId };
  }
  const paused = (at: Date | null) => db.client.app.update({ where: { appId }, data: { pausedAt: at } });
  const finished = (): EventJob => ({
    userId,
    event: "run.finished",
    data: { pipeline: "Search", status: "DONE", outputs: {} },
    source: { runId: randomUUID(), pipelineId: searchId, depth: 0 },
  });

  it("none of its pipelines starts by an event, a webhook, a schedule or flow.later, by id or by name; others do", async () => {
    const watcher = await enabled(pipeline("After search", "{ on: run.finished, pipeline: Search }"));
    await enabled(pipeline("Old after search", "{ on: run.finished, pipeline: Search }"), false);
    const outside = await enabled(pipeline("Plain after search", "{ on: run.finished, pipeline: Search }", ""));
    const scheduled = await enabled(pipeline("Nightly", '{ schedule: "0 3 * * *" }'));
    const hooked = await enabled(pipeline("Hook", "{ webhook: token }"));
    const webhookId = randomBytes(32).toString("base64url");
    const secret = randomBytes(32).toString("base64url");
    await db.client.webhook.create({ data: { webhookId, userId, pipelineId: hooked.pipelineId, secretHash: createHash("sha256").update(secret).digest("hex"), ...seal(keys, webhookId, secret) } });
    const reminder = await enabled(pipeline("Reminder", "{ on: flow.later }"));
    const due = () =>
      db.client.scheduledStart.create({ data: { userId, pipelineId: reminder.pipelineId, data: {}, fireAt: new Date(Date.now() - 1000) } });
    const call = { webhookId, body: Buffer.from("{}").toString("base64"), signature: null, event: "push", receivedAt: new Date().toISOString() };

    await paused(new Date());
    const started = await triggers.fire(finished());
    expect(await db.client.run.findMany({ where: { runId: { in: started } }, select: { pipelineVersionId: true } })).toEqual([{ pipelineVersionId: outside.versionId }]);
    expect(await handlers.trigger(scheduled.pipelineId)).toBeNull();
    expect(await triggers.webhook(call)).toBeNull();
    const skipped = await due();
    expect(await triggers.fireLater({ scheduledStartId: skipped.scheduledStartId })).toBeNull();
    expect(await db.client.scheduledStart.findUniqueOrThrow({ where: { scheduledStartId: skipped.scheduledStartId } })).toMatchObject({
      status: "SKIPPED",
      reason: `"Reminder"'s App was paused`,
    });
    await expect(runner.start(watcher.versionId, { trigger: "manual" })).rejects.toThrow(AppPausedError);
    expect(await runner.start(watcher.versionId, { trigger: "dry-run", dryRun: true })).toEqual(expect.any(String));

    await paused(null);
    expect(await triggers.fire(finished())).toHaveLength(3);
    expect(await handlers.trigger(scheduled.pipelineId)).toEqual(expect.any(String));
    expect(await triggers.webhook(call)).toEqual(expect.any(String));
    expect(await triggers.fireLater({ scheduledStartId: (await due()).scheduledStartId })).toEqual(expect.any(String));
  });

  it("its data changes only by a run that started before it was paused", async () => {
    const { versionId } = await enabled(pipeline("Books", "{ on: run.finished, pipeline: Search }"));
    const run = (startedAt: Date) => db.client.run.create({ data: { userId, pipelineVersionId: versionId, trigger: "manual", startedAt } });
    const before = await run(new Date(Date.now() - 60_000));
    await paused(new Date(Date.now() - 30_000));
    const after = await run(new Date());
    const context = (runId: string): StepContext => ({
      runId,
      userId,
      pipelineId: randomUUID(),
      stepId: "s",
      stepKey: "save",
      itemIndex: null,
      dryRun: false,
      app: "Shelf",
      recordUsage: () => undefined,
      attention: NO_ATTENTION,
    });
    const save = (runId: string, isbn: string) =>
      new SaveStep(db.client).execute(defaultCatalog().get("data.save")!.input.parse({ type: "Book", items: [{ isbn, title: "Dune" }] }), context(runId));

    await save(before.runId, "1");
    await expect(save(after.runId, "2")).rejects.toThrow('"Shelf" is paused: its data changes only by the runs that started before');
    expect((await db.client.dataEntity.findMany({ where: { appId }, select: { key: true } })).map((e) => e.key)).toEqual(["1"]);
  });
});
