import { payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { RunControls } from "../src/runner/run-controls";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { catalog, Counting, createVersion } from "./support/test-steps";

const PEOPLE = [
  { title: "Ana", applyUrl: "https://jobs.example.org/a", recruiter: "ana@acme.test" },
  { title: "Bob", applyUrl: "https://jobs.example.org/b", recruiter: "bob@acme.test" },
  { title: "Eve", applyUrl: "https://jobs.example.org/e", recruiter: "eve@acme.test" },
];

const source = (onError: "stop" | "continue") => `
title: Send ${onError}
policy: { allowedRecipients: [ana@acme.test, bob@acme.test, eve@acme.test] }
steps:
  - id: search
    type: test.search
    with: { query: people }
  - id: send
    type: test.send
    forEach: "{{search.items}}"
    onError: ${onError}
    with: { to: "{{item.recruiter}}", body: "Hi {{item.title}}" }
  - id: tell
    type: test.note
    forEach: "{{search.items}}"
    with: { text: "sent to {{item.title}}" }
`;

// M73-T4: a connector failing halfway: a list of sends where one fails after those before it went out
describe("a send failing halfway through a list", () => {
  let db: PrismaConnection;
  let userId: string;
  let send: Counting;
  let tell: Counting;
  let runner: PipelineRunner;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(() => {
    // Bob's send fails: the connection dropped after the message went out, say.
    send = new Counting("test.send", (input) => {
      if (input.to === "bob@acme.test") throw new Error("socket hang up");
      return { messageId: `m-${String(input.to)}` };
    });
    tell = new Counting("test.note", (input) => ({ text: input.text }));
    const search = new Counting("test.search", () => ({ items: PEOPLE }));
    runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([search, send, tell]), new RunControls(db.client));
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  const start = async (onError: "stop" | "continue") =>
    runner.start(await createVersion(db.client, userId, source(onError)), { trigger: "manual" });

  async function approve(runId: string, ...indexes: number[]) {
    for (const index of indexes) {
      const proposal = await db.client.proposal.findFirstOrThrow({ where: { runId, itemIndex: index } });
      const payload = proposal.originalPayload as Prisma.InputJsonValue;
      await db.client.proposal.update({
        where: { proposalId: proposal.proposalId },
        data: { status: "APPROVED", finalPayload: payload, payloadHash: payloadHash(payload) },
      });
    }
  }

  async function after(runId: string) {
    const run = await db.client.run.findUniqueOrThrow({
      where: { runId },
      include: { steps: { orderBy: [{ stepKey: "asc" }, { itemIndex: "asc" }] }, proposals: { orderBy: { itemIndex: "asc" } } },
    });
    return {
      status: run.status,
      summary: run.summary,
      steps: run.steps.map((s) => `${s.stepKey}#${s.itemIndex ?? "-"} ${s.status}${s.error ? `: ${s.error}` : ""}`),
      proposals: run.proposals.map((p) => p.status),
    };
  }

  const sentTo = () => send.calls.map((c) => c.to);

  it("stop: the run fails at Bob's send; Ana's stays sent, and Eve's proposal expires: nothing could send it", async () => {
    const runId = await start("stop");
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId, 0);
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId, 1);
    expect(await runner.advance(runId)).toBe("FAILED");

    expect(sentTo()).toEqual(["ana@acme.test", "bob@acme.test"]);
    expect(await after(runId)).toEqual({
      status: "FAILED",
      summary: "send #2: socket hang up",
      steps: [
        "search#- DONE",
        "send#0 DONE",
        "send#1 FAILED: socket hang up",
        "sendGate#0 DONE",
        "sendGate#1 DONE",
        "sendGate#2 WAITING",
        "tell#0 DONE",
      ],
      // Eve's waited in the inbox: the run can't go on (a send that may have gone out isn't retried).
      proposals: ["DONE", "FAILED", "EXPIRED"],
    });
  });

  it("stop: one approved before the failure, its turn not come, expires too: it was never sent", async () => {
    const runId = await start("stop");
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId, 0, 1, 2);
    expect(await runner.advance(runId)).toBe("FAILED");

    expect(sentTo()).toEqual(["ana@acme.test", "bob@acme.test"]);
    expect((await after(runId)).proposals).toEqual(["DONE", "FAILED", "EXPIRED"]);
  });

  it("continue: Ana's and Eve's go out, Bob's fails alone, its later steps skipped; the run is done saying so", async () => {
    const runId = await start("continue");
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId, 0, 1, 2);
    expect(await runner.advance(runId)).toBe("DONE");

    expect(sentTo()).toEqual(["ana@acme.test", "bob@acme.test", "eve@acme.test"]);
    expect(tell.calls.map((c) => c.text)).toEqual(["sent to Ana", "sent to Eve"]);
    expect(await after(runId)).toEqual({
      status: "DONE",
      summary: "1 item failed: send #2",
      steps: [
        "search#- DONE",
        "send#0 DONE",
        "send#1 FAILED: socket hang up",
        "send#2 DONE",
        "sendGate#0 DONE",
        "sendGate#1 DONE",
        "sendGate#2 DONE",
        "tell#0 DONE",
        "tell#1 SKIPPED: Its item failed at an earlier step",
        "tell#2 DONE",
      ],
      proposals: ["DONE", "FAILED", "DONE"],
    });
  });

  it("a failure a retry goes on from keeps the waiting proposals: approved after the retry, they are sent", async () => {
    // Ana's note fails while Bob's and Eve's sends wait for a decision: no send failed, so the run can be retried.
    tell.failuresLeft = 1;
    const runId = await start("stop");
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId, 0);
    expect(await runner.advance(runId)).toBe("FAILED");
    expect((await after(runId)).proposals).toEqual(["DONE", "PENDING_REVIEW", "PENDING_REVIEW"]);

    // As the api's retry does (RunsService.retry).
    await db.client.step.deleteMany({ where: { runId, status: "FAILED" } });
    await db.client.run.update({ where: { runId }, data: { status: "QUEUED", finishedAt: null, summary: null } });
    send = new Counting("test.send", (input) => ({ messageId: `m-${String(input.to)}` }));
    runner = new PipelineRunner(
      db.client,
      catalog,
      new ExecutorRegistry([new Counting("test.search", () => ({ items: PEOPLE })), send, tell]),
      new RunControls(db.client),
    );
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId, 1, 2);
    expect(await runner.advance(runId)).toBe("DONE");
    expect(sentTo()).toEqual(["bob@acme.test", "eve@acme.test"]);
    expect((await after(runId)).proposals).toEqual(["DONE", "DONE", "DONE"]);
  });

  it("a send cut off by a restart: the run fails, and the proposals still waiting expire", async () => {
    const runId = await start("stop");
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId, 0);
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    // As a worker killed while Ana's send went out leaves it.
    await db.client.step.updateMany({ where: { runId, stepKey: "send", itemIndex: 0 }, data: { status: "RUNNING", finishedAt: null } });
    await db.client.run.update({ where: { runId }, data: { status: "RUNNING" } });

    expect(await runner.recoverInterrupted()).toEqual([]);
    const state = await after(runId);
    expect(state.status).toBe("FAILED");
    expect(state.steps).toContain("send#0 FAILED: Interrupted while acting; check the target before retrying");
    expect(state.proposals).toEqual(["DONE", "EXPIRED", "EXPIRED"]);
  });
});
