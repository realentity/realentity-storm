import { payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection, type Proposal, type RunStatus } from "@realentity/storm-db";
import { JobQueue, QUEUES } from "@realentity/storm-queue";
import { TestEnvironment } from "@realentity/storm-testing";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { restartCatalog, restartCompiler } from "./support/restart-steps";
import { createVersion } from "./support/test-steps";

const NOTES = `
title: Notes
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: note
    type: test.note
    with: { text: "dotnet" }
  - id: again
    type: test.note
    with: { text: "{{note.text}}" }
`;

const SEND = `
title: Send
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: send
    type: test.send
    with: { to: "ana@acme.test", body: "Thanks" }
`;

const REPLY = `
title: Replies
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: send
    type: test.send
    forEach: "{{search.items}}"
    with: { to: "{{item.recruiter}}", body: "Thanks for {{item.title}}" }
`;

const WATCH = `
title: Watch
steps:
  - id: watch
    type: test.watch
    with: { url: "https://jobs.example.org" }
`;

const PICK = `
title: Pick
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: pick
    type: gate.review
    with: { items: "{{search.items}}" }
  - id: tell
    type: test.note
    forEach: "{{pick.selected}}"
    with: { text: "{{item.title}}" }
`;

/** The run queues' heartbeat (60 s) and pg-boss's check (every 60 s), with a margin. */
const HEARTBEAT_MISSED = 180_000;

interface Call {
  pid: number;
  /** A step's type, "ready", or an event the runner told: "proposal", or "step" with its key, item and status. */
  type: string;
  stepKey?: string;
  itemIndex?: number | null;
  status?: string;
}

// M73-T4: the worker killed in the middle of a run and started again, a process of its own each time, not a run's rows
// set by hand: what was in flight goes on, what acted is never done twice.
describe("a worker killed in the middle of a run, and started again", () => {
  let db: PrismaConnection;
  let userId: string;
  let queue: JobQueue;
  let runner: PipelineRunner;
  let dir: string;
  let calls: string;
  const workers: ChildProcess[] = [];

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    queue = await JobQueue.start({ connectionString: process.env.DATABASE_URL!, role: "api" });
    runner = new PipelineRunner(db.client, restartCatalog, new ExecutorRegistry([]));
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "storm-restart-"));
    calls = join(dir, "calls.jsonl");
    for (const name of [QUEUES.runs, QUEUES.runsHeaded]) await queue.boss.deleteAllJobs(name);
  });

  afterEach(async () => {
    for (const worker of workers.splice(0)) await kill(worker);
    for (const name of [QUEUES.runs, QUEUES.runsHeaded]) await queue.boss.deleteAllJobs(name);
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await rm(dir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await queue.stop();
    await db.close();
  });

  const read = (): Call[] =>
    existsSync(calls)
      ? readFileSync(calls, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Call)
      : [];
  const callsOf = (type: string) => read().filter((c) => c.type === type);

  async function until<T>(what: string, check: () => Promise<T | undefined> | T | undefined, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`Waited too long for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** A worker of its own; `hang` never ends there (see worker-process). Ready once it takes jobs. */
  async function worker(hang?: string): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["--import", "tsx", join(__dirname, "support", "worker-process.ts")], {
      cwd: join(__dirname, ".."),
      env: { ...process.env, STORM_TEST_CALLS: calls, ...(hang ? { STORM_TEST_HANG: hang } : {}) },
      stdio: ["ignore", "ignore", "inherit"],
    });
    workers.push(child);
    await until(`worker ${child.pid} to be ready`, () => read().some((c) => c.type === "ready" && c.pid === child.pid));
    return child;
  }

  /** As a crash or an out-of-memory kill would end it: nothing of it runs after. */
  async function kill(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    workers.splice(workers.indexOf(child), 1);
  }

  async function queued(source: string, dryRun = false): Promise<string> {
    const version = await createVersion(db.client, userId, source, restartCompiler);
    const runId = await runner.start(version, dryRun ? { trigger: "dry-run", dryRun } : { trigger: "manual" });
    await queue.enqueueRun(await db.client.run.findUniqueOrThrow({ where: { runId } }));
    return runId;
  }

  const status = async (runId: string) => (await db.client.run.findUniqueOrThrow({ where: { runId } })).status;
  const reaches = (runId: string, wanted: RunStatus, timeoutMs?: number) =>
    until(`the run to be ${wanted}`, async () => (await status(runId)) === wanted, timeoutMs);
  const steps = (runId: string) =>
    db.client.step.findMany({ where: { runId }, orderBy: { startedAt: "asc" }, select: { stepKey: true, status: true, error: true } });
  const proposals = (runId: string): Promise<Proposal[]> => db.client.proposal.findMany({ where: { runId } });

  /** What the api does on approval: the payload as proposed or as edited, its hash, and the run sent to the queue again. */
  async function approve(proposal: Proposal, payload = proposal.originalPayload as Prisma.InputJsonValue): Promise<void> {
    await db.client.proposal.update({
      where: { proposalId: proposal.proposalId },
      data: { status: "APPROVED", finalPayload: payload, payloadHash: payloadHash(payload) },
    });
    await queue.enqueueRun(await db.client.run.findUniqueOrThrow({ where: { runId: proposal.runId } }));
  }

  it("a read cut off runs again; what finished doesn't; a job for the run that comes again later does nothing", async () => {
    const first = await worker("test.note");
    const runId = await queued(NOTES);
    await until("the note to start", () => callsOf("test.note").length === 1);
    await kill(first);
    expect(await status(runId)).toBe("RUNNING");

    const second = await worker();
    await reaches(runId, "DONE");
    expect(callsOf("test.search").map((c) => c.pid)).toEqual([first.pid]);
    expect(callsOf("test.note").map((c) => c.pid)).toEqual([first.pid, second.pid, second.pid]);
    expect(await steps(runId)).toEqual([
      { stepKey: "search", status: "DONE", error: null },
      { stepKey: "note", status: "DONE", error: null },
      { stepKey: "again", status: "DONE", error: null },
    ]);

    // As pg-boss does once the killed worker's job expires.
    await queue.enqueueRun(await db.client.run.findUniqueOrThrow({ where: { runId } }));
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(await status(runId)).toBe("DONE");
    expect(callsOf("test.note")).toHaveLength(3);
  });

  it("an act cut off is never done again: the run fails, saying to check the target", async () => {
    const first = await worker("test.send");
    const runId = await queued(SEND);
    const [proposal] = await until("the proposal", async () => (await proposals(runId))[0] && proposals(runId));
    await approve(proposal);
    await until("the send to start", () => callsOf("test.send").length === 1);
    await kill(first);

    await worker();
    await reaches(runId, "FAILED");
    expect(callsOf("test.send").map((c) => c.pid)).toEqual([first.pid]);
    const run = await db.client.run.findUniqueOrThrow({ where: { runId } });
    expect(run.summary).toBe("Interrupted during a side-effect step");
    expect(await steps(runId)).toContainEqual({
      stepKey: "send",
      status: "FAILED",
      error: "Interrupted while acting; check the target before retrying",
    });
  });

  it("a gate cut off once its proposal is made proposes nothing again: the one proposal is decided, the act done once", async () => {
    const first = await worker("proposal");
    const runId = await queued(SEND);
    await until("the proposal to be told", () => callsOf("proposal").length === 1);
    await kill(first);

    const second = await worker();
    await reaches(runId, "WAITING_FOR_USER");
    const made = await proposals(runId);
    expect(made).toHaveLength(1);
    // The live view hears the step waits again; the proposal isn't told twice.
    const told = read().filter((c) => c.pid === second.pid);
    expect(told).toContainEqual(expect.objectContaining({ type: "step", stepKey: "sendGate", status: "WAITING" }));
    expect(told.filter((c) => c.type === "proposal")).toEqual([]);
    await approve(made[0]);
    await reaches(runId, "DONE");
    expect(callsOf("test.send")).toHaveLength(1);
  });

  it("a gate over items cut off before its second proposal: the first is kept, the second made after the restart", async () => {
    const first = await worker("sendGate#1 RUNNING");
    const runId = await queued(REPLY);
    await until("the second gate to start", () => read().some((c) => c.stepKey === "sendGate" && c.itemIndex === 1));
    await kill(first);

    await worker();
    await reaches(runId, "WAITING_FOR_USER");
    await until("both proposals", async () => (await proposals(runId)).length === 2);
    const made = await proposals(runId);
    expect(made.map((p) => [p.itemIndex, p.target]).sort()).toEqual([
      [0, "ana@acme.test"],
      [1, "bob@other.test"],
    ]);
    for (const proposal of made) await approve(proposal);
    await reaches(runId, "DONE");
    expect(
      callsOf("test.send")
        .map((c) => (c as Call & { input: { to: string } }).input.to)
        .sort(),
    ).toEqual(["ana@acme.test", "bob@other.test"]);
  });

  it("a review cut off the same way waits on its one proposal: the items picked there go on", async () => {
    const first = await worker("proposal");
    const runId = await queued(PICK);
    await until("the proposal to be told", () => callsOf("proposal").length === 1);
    await kill(first);

    await worker();
    await reaches(runId, "WAITING_FOR_USER");
    const made = await proposals(runId);
    expect(made).toHaveLength(1);
    const [, lead] = (made[0].originalPayload as { items: Prisma.InputJsonValue[] }).items;
    await approve(made[0], { items: [lead] });
    await reaches(runId, "DONE");
    expect(callsOf("test.note")).toEqual([expect.objectContaining({ input: { text: "Lead .NET" } })]);
  });

  it("a dry run cut off once its preview is made goes on from that preview, the act not done", async () => {
    const first = await worker("proposal");
    const runId = await queued(SEND, true);
    await until("the preview to be told", () => callsOf("proposal").length === 1);
    await kill(first);

    await worker();
    await reaches(runId, "DONE");
    expect((await proposals(runId)).map((p) => p.status)).toEqual(["PREVIEW"]);
    expect(await steps(runId)).toEqual([
      { stepKey: "search", status: "DONE", error: null },
      { stepKey: "sendGate", status: "DONE", error: null },
      { stepKey: "send", status: "SKIPPED", error: "Dry run: not executed" },
    ]);
    expect(callsOf("test.send")).toEqual([]);
  });

  it(
    "a headed run cut off goes on after the restart; the dead worker's job doesn't hold the next one back",
    async () => {
      const first = await worker("test.watch");
      const runId = await queued(WATCH);
      await until("the watch to start", () => callsOf("test.watch").length === 1);
      await kill(first);

      // pg-boss fails the job once the dead worker's heartbeat is missed (a minute), checking every minute.
      await worker();
      await reaches(runId, "DONE", HEARTBEAT_MISSED);
      const next = await queued(WATCH);
      await reaches(next, "DONE");
      expect(callsOf("test.watch")).toHaveLength(3);
    },
    HEARTBEAT_MISSED + 60_000,
  );

  it("a decision made while no worker runs is acted on once one starts", async () => {
    const first = await worker();
    const runId = await queued(SEND);
    await reaches(runId, "WAITING_FOR_USER");
    await kill(first);

    await approve((await proposals(runId))[0]);
    const second = await worker();
    await reaches(runId, "DONE");
    expect(callsOf("test.send").map((c) => c.pid)).toEqual([second.pid]);
  });
});
