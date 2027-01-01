import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { ModelRouter } from "@realentity/storm-llm";
import { JobQueue, QUEUES } from "@realentity/storm-queue";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { JobHandlers } from "../src/jobs/job-handlers";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { coreSteps } from "../src/steps/core-steps";
import { createVersion } from "./support/test-steps";

/** A scheduled pipeline with a gate: started through the public API, as Run does it. */
const PICK = `
title: Api pick
trigger: { schedule: "0 8 * * *" }
steps:
  - id: jobs
    type: data.filter
    with:
      items: [{ title: "Senior .NET" }, { title: "PHP" }]
      where: [{ field: title, op: contains, value: ".NET" }]
  - id: shortlist
    type: gate.review
    with: { items: "{{jobs.items}}" }
`;

// M81-T3, M81-I2 (the worker's half): a run an access token started runs as any other, and stops at its gate
describe("a run started through the public API", () => {
  let db: PrismaConnection;
  let userId: string;
  let queue: JobQueue;
  let pipelineVersionId: string | undefined;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    queue = await JobQueue.start({ connectionString: process.env.DATABASE_URL!, role: "worker" });
    for (const name of Object.values(QUEUES)) await queue.boss.deleteAllJobs(name);
  });

  afterAll(async () => {
    for (const name of Object.values(QUEUES)) await queue.boss.offWork(name);
    await db.client.run.deleteMany({ where: { trigger: "api" } });
    // Its pipeline too, and the Tests App it went into once nothing else is there: left, a later file's cleanup of all
    // Apps fails on them (Pipelines_appId_fkey).
    if (pipelineVersionId) {
      const { pipeline } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId }, select: { pipeline: { select: { pipelineId: true, appId: true } } } });
      await db.client.pipeline.delete({ where: { pipelineId: pipeline.pipelineId } });
      if ((await db.client.pipeline.count({ where: { appId: pipeline.appId } })) === 0) await db.client.app.delete({ where: { appId: pipeline.appId } });
    }
    await queue.stop();
    await db.close();
  });

  it("stops at its gate for the user's approval, its token named", async () => {
    const none = () => Promise.reject(new Error("not in this test"));
    const steps = coreSteps({
      llm: { structured: none },
      router: new ModelRouter(() => Promise.resolve(null)),
      telegram: { botToken: "123:test-token", chatId: "42" },
      fetch: () => Promise.resolve(new Response(JSON.stringify({ ok: true }))),
      mail: { fetch: none, recent: none, attachments: none, thread: none, send: none },
      prisma: db.client,
    });
    const handlers = new JobHandlers(db.client, new PipelineRunner(db.client, defaultCatalog(), new ExecutorRegistry(steps)), queue);
    await handlers.consume({ concurrency: 1, pollingIntervalSeconds: 0.5 });

    // As the api writes it (RunsService.start with a token): trigger api, the token's name.
    pipelineVersionId = await createVersion(db.client, userId, PICK, new PipelineCompiler(defaultCatalog()));
    const run = await db.client.run.create({ data: { userId, pipelineVersionId, trigger: "api", startedByToken: "script", status: "QUEUED" } });
    await queue.enqueueRun({ runId: run.runId, headed: false });

    const deadline = Date.now() + 15_000;
    let status = run.status as string;
    while (status !== "WAITING_FOR_USER" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      status = (await db.client.run.findUniqueOrThrow({ where: { runId: run.runId } })).status;
    }
    expect(status).toBe("WAITING_FOR_USER");
    const proposal = await db.client.proposal.findFirstOrThrow({ where: { runId: run.runId } });
    expect(proposal.status).toBe("PENDING_REVIEW");
    expect((await db.client.run.findUniqueOrThrow({ where: { runId: run.runId } })).startedByToken).toBe("script");
  });
});
