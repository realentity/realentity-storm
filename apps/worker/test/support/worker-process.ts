/**
 * M73-T4: a worker of its own, for the tests that kill one in the middle of a run and start another (restart.e2e-spec).
 * Started with `node --import tsx`, so a kill ends this process and nothing else. It recovers what was in flight, as the
 * worker does at startup, then takes runs from the queue with the test steps.
 *
 * STORM_TEST_CALLS: a file each step call is added to, one JSON line each, so the calls of both processes are counted.
 * Each event the runner tells is added too ("proposal", or "step" with the step's key, item and status).
 * STORM_TEST_HANG: what never ends here, so the process is killed while it waits: a step type's call, "proposal" (the
 * event told once a proposal is made), or a step's event as "<key>#<item> <status>" ("sendGate#1 RUNNING").
 */
import { createPrismaConnection } from "@realentity/storm-db";
import { JobQueue } from "@realentity/storm-queue";
import { appendFileSync } from "node:fs";
import { JobHandlers } from "../../src/jobs/job-handlers";
import { PipelineRunner, type EventSink } from "../../src/runner/pipeline-runner";
import { RunControls } from "../../src/runner/run-controls";
import { ExecutorRegistry, type StepExecutor } from "../../src/runner/step-executor";
import { restartCatalog } from "./restart-steps";
import { JOBS } from "./test-steps";

const calls = process.env.STORM_TEST_CALLS!;
const hang = process.env.STORM_TEST_HANG;
const never = () => new Promise<never>(() => undefined);
const told = (line: Record<string, unknown>) => appendFileSync(calls, `${JSON.stringify({ pid: process.pid, ...line })}\n`);

const outputs: Record<string, (input: Record<string, unknown>) => unknown> = {
  "test.search": () => ({ items: JOBS }),
  "test.note": (input) => ({ text: `note: ${String(input.text)}` }),
  "test.send": () => ({ messageId: "m-1" }),
  "test.watch": () => ({ seen: true }),
};

const executors: StepExecutor[] = Object.entries(outputs).map(([type, produce]) => ({
  type,
  async execute(input: Record<string, unknown>) {
    told({ type, input });
    if (hang === type) await never();
    return produce(input);
  },
}));

const events: EventSink = async (_userId, event) => {
  told({ ...event });
  const step = event.type === "step" ? `${event.stepKey}#${event.itemIndex ?? ""} ${event.status}` : undefined;
  if (hang === event.type || (step && hang === step)) await never();
};

async function main(): Promise<void> {
  const db = createPrismaConnection();
  const queue = await JobQueue.start({ connectionString: process.env.DATABASE_URL!, role: "worker" });
  const runner = new PipelineRunner(db.client, restartCatalog, new ExecutorRegistry(executors), new RunControls(db.client), events);
  const handlers = new JobHandlers(db.client, runner, queue);
  await handlers.recover();
  await handlers.consume({ concurrency: 1, pollingIntervalSeconds: 0.5 });
  told({ type: "ready" });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
