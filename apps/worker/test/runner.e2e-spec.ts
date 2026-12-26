import { payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection, type Proposal } from "@realentity/storm-db";
import { emptyUsage } from "@realentity/storm-llm";
import { type AppEvent, type TelegramMessage } from "@realentity/storm-shared";
import { defaultCatalog } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { RunControls } from "../src/runner/run-controls";
import { ExecutorRegistry, type StepExecutor } from "../src/runner/step-executor";
import { catalog, Counting, createVersion, JOBS, TEST_STEPS } from "./support/test-steps";

describe("PipelineRunner", () => {
  let db: PrismaConnection;
  let userId: string;
  let search: Counting, note: Counting, send: Counting, submit: Counting, telegram: Counting;
  let runner: PipelineRunner;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(() => {
    search = new Counting("test.search", () => ({ items: JOBS }));
    note = new Counting("test.note", (input) => ({ text: `note: ${String(input.text)}` }));
    send = new Counting("test.send", () => ({ messageId: "m-1" }));
    submit = new Counting("test.submit", (input) => ({ confirmation: `applied via ${String(input.url)}` }));
    telegram = new Counting("notify.telegram", () => ({ sent: true }));
    runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([search, note, send, submit, telegram]));
  });

  afterEach(async () => {
    // Runs keep their pipeline version (no cascade): delete runs first.
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  const version = (source: string): Promise<string> => createVersion(db.client, userId, source);

  const proposals = (runId: string): Promise<Proposal[]> =>
    db.client.proposal.findMany({ where: { runId }, orderBy: [{ itemIndex: "asc" }] });

  /** What the api does on approval (M3 inbox): final payload, its hash, approved new targets. */
  async function approve(
    proposal: Proposal,
    edit?: (p: Record<string, unknown>) => Record<string, unknown>,
    approvedNewTargets: string[] = [],
  ) {
    const finalPayload = edit
      ? edit(proposal.originalPayload as Record<string, unknown>)
      : (proposal.originalPayload as Record<string, unknown>);
    await db.client.proposal.update({
      where: { proposalId: proposal.proposalId },
      data: {
        status: "APPROVED",
        finalPayload: finalPayload as Prisma.InputJsonValue,
        payloadHash: payloadHash(finalPayload),
        approvedNewTargets,
      },
    });
  }

  const reject = (proposal: Proposal) =>
    db.client.proposal.update({ where: { proposalId: proposal.proposalId }, data: { status: "REJECTED" } });

  const DIGEST = `
title: Digest
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: summary
    type: test.note
    with: { text: "Jobs: {{search.items}}" }
  - id: tell
    type: notify.telegram
    with: { text: "{{summary.text}}" }
`;

  // M2-I1
  it("runs a pipeline end to end and records every step's input and output", async () => {
    const runId = await runner.start(await version(DIGEST), { trigger: "manual" });
    await expect(runner.advance(runId)).resolves.toBe("DONE");

    const steps = await db.client.step.findMany({ where: { runId }, orderBy: { startedAt: "asc" } });
    expect(steps.map((s) => [s.stepKey, s.status])).toEqual([
      ["search", "DONE"],
      ["summary", "DONE"],
      ["tell", "DONE"],
    ]);
    expect(steps[1]?.input).toEqual({ text: `Jobs: ${JSON.stringify(JOBS)}` });
    expect(telegram.calls).toEqual([{ text: `note: Jobs: ${JSON.stringify(JOBS)}` }]);
    const run = await db.client.run.findUniqueOrThrow({ where: { runId } });
    expect(run.finishedAt).not.toBeNull();
  });

  // M3-T2
  it("reports run, step and proposal changes as events, and a failing event sink never fails the run", async () => {
    const events: AppEvent[] = [];
    const recording = new PipelineRunner(
      db.client,
      catalog,
      new ExecutorRegistry([search, note, send, submit, telegram]),
      undefined,
      (owner, event) => {
        expect(owner).toBe(userId);
        events.push(event);
        return Promise.resolve();
      },
    );
    const pipelineVersionId = await version(APPLY);
    const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId } });
    const runId = await recording.start(pipelineVersionId, { trigger: "manual" });
    await expect(recording.advance(runId)).resolves.toBe("WAITING_FOR_USER");

    const runEvents = events.filter((e) => e.type === "run");
    expect(runEvents).toEqual([
      { type: "run", runId, pipelineId, status: "QUEUED" },
      { type: "run", runId, pipelineId, status: "RUNNING" },
      { type: "run", runId, pipelineId, status: "WAITING_FOR_USER" },
    ]);
    const open = await proposals(runId);
    expect(events.filter((e) => e.type === "proposal")).toEqual(
      open.map((p) => ({ type: "proposal", proposalId: p.proposalId, runId, status: "PENDING_REVIEW" })),
    );
    expect(events).toContainEqual({ type: "step", runId, stepKey: "search", itemIndex: null, status: "RUNNING" });
    expect(events).toContainEqual({ type: "step", runId, stepKey: "search", itemIndex: null, status: "DONE" });
    // Every event names ids and statuses only, never a payload.
    for (const event of events) expect(Object.keys(event).sort()).not.toContain("payload");

    const failing = new PipelineRunner(db.client, catalog, new ExecutorRegistry([search, note, send, submit, telegram]), undefined, () =>
      Promise.reject(new Error("database gone")),
    );
    const digest = await failing.start(await version(DIGEST), { trigger: "manual" });
    await expect(failing.advance(digest)).resolves.toBe("DONE");
  });

  const APPLY = `
title: Apply
policy: { allowedDomains: [jobs.example.org] }
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: letter
    type: test.note
    forEach: "{{search.items}}"
    with: { text: "Dear {{item.recruiter}}, about {{item.title}}" }
  - id: apply
    type: test.submit
    forEach: "{{search.items}}"
    with: { url: "{{item.applyUrl}}", letter: "{{letter.text}}" }
`;

  // M2-I2, M2-T10
  it("fans out per item: one step and one proposal per item, aligned values, waits for every decision", async () => {
    const runId = await runner.start(await version(APPLY), { trigger: "manual" });
    await expect(runner.advance(runId)).resolves.toBe("WAITING_FOR_USER");

    const [p0, p1] = await proposals(runId);
    expect([p0?.itemIndex, p1?.itemIndex]).toEqual([0, 1]);
    expect(p0?.originalPayload).toEqual({ url: JOBS[0].applyUrl, letter: "note: Dear ana@acme.test, about Senior .NET" });
    expect(p1?.targets).toEqual([{ field: "url", kind: "domain", value: "careers.other.test", basis: "provenance", isNew: true }]);
    expect(submit.calls).toHaveLength(0);

    await approve(p0);
    await expect(runner.advance(runId)).resolves.toBe("WAITING_FOR_USER");
    expect(submit.calls.map((c) => c.url)).toEqual([JOBS[0].applyUrl]);

    await approve(p1);
    await expect(runner.advance(runId)).resolves.toBe("DONE");
    expect(submit.calls.map((c) => c.url)).toEqual([JOBS[0].applyUrl, JOBS[1].applyUrl]);
    expect(search.calls).toHaveLength(1);
    expect(note.calls).toHaveLength(2);
    await expect(proposals(runId)).resolves.toEqual([
      expect.objectContaining({ status: "DONE" }),
      expect.objectContaining({ status: "DONE" }),
    ]);
  });

  it("skips an item's side effect when the user rejects it, and acts on the others", async () => {
    const runId = await runner.start(await version(APPLY), { trigger: "manual" });
    await runner.advance(runId);
    const [p0, p1] = await proposals(runId);
    await reject(p0);
    await approve(p1);
    await expect(runner.advance(runId)).resolves.toBe("DONE");
    expect(submit.calls.map((c) => c.url)).toEqual([JOBS[1].applyUrl]);
    const applySteps = await db.client.step.findMany({ where: { runId, stepKey: "apply" }, orderBy: { itemIndex: "asc" } });
    expect(applySteps.map((s) => s.status)).toEqual(["SKIPPED", "DONE"]);
  });

  it("uses the user's edited payload, not the original", async () => {
    const runId = await runner.start(await version(APPLY), { trigger: "manual" });
    await runner.advance(runId);
    const [p0, p1] = await proposals(runId);
    await approve(p0, (p) => ({ ...p, letter: "My own words" }));
    await reject(p1);
    await runner.advance(runId);
    expect(submit.calls).toEqual([{ url: JOBS[0].applyUrl, letter: "My own words" }]);
  });

  it("lets the user pick items at gate.review; the selection can only drop items", async () => {
    const runId = await runner.start(
      await version(`
title: Pick
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: pick
    type: gate.review
    with: { items: "{{search.items}}" }
  - id: tell
    type: notify.telegram
    forEach: "{{pick.selected}}"
    with: { text: "{{item.title}}" }
`),
      { trigger: "manual" },
    );
    await expect(runner.advance(runId)).resolves.toBe("WAITING_FOR_USER");
    const [review] = await proposals(runId);
    await approve(review, () => ({ items: [JOBS[1], { title: "Injected", applyUrl: "https://evil.test", recruiter: "x@evil.test" }] }));
    await expect(runner.advance(runId)).resolves.toBe("DONE");
    expect(telegram.calls).toEqual([{ text: "Lead .NET" }]);
  });

  // M2-I3
  it("resumes after a crash from the last completed step; nothing that finished runs again", async () => {
    const runId = await runner.start(await version(DIGEST), { trigger: "manual" });
    await runner.advance(runId);
    // Simulate a worker killed while "summary" was running.
    await db.client.run.update({ where: { runId }, data: { status: "RUNNING", finishedAt: null } });
    await db.client.step.updateMany({ where: { runId, stepKey: "summary" }, data: { status: "RUNNING" } });
    await db.client.step.deleteMany({ where: { runId, stepKey: "tell" } });

    await expect(runner.recoverInterrupted()).resolves.toEqual([runId]);
    await expect(runner.advance(runId)).resolves.toBe("DONE");
    expect(search.calls).toHaveLength(1);
    expect(note.calls).toHaveLength(2); // the interrupted step re-ran once
    expect(telegram.calls).toHaveLength(2); // once before the "crash", once after (it had been deleted)
  });

  it("does not re-run a side-effect step that was interrupted", async () => {
    const runId = await runner.start(await version(APPLY), { trigger: "manual" });
    await runner.advance(runId);
    for (const p of await proposals(runId)) await approve(p);
    await runner.advance(runId);
    await db.client.run.update({ where: { runId }, data: { status: "RUNNING", finishedAt: null } });
    await db.client.step.updateMany({ where: { runId, stepKey: "apply", itemIndex: 1 }, data: { status: "RUNNING" } });

    await expect(runner.recoverInterrupted()).resolves.toEqual([]);
    const run = await db.client.run.findUniqueOrThrow({ where: { runId } });
    expect(run.status).toBe("FAILED");
    await expect(runner.advance(runId)).resolves.toBe("FAILED");
    expect(submit.calls).toHaveLength(2);
  });

  // M2-I4
  it("retries a failing step as configured, but never a side-effect step", async () => {
    const runId = await runner.start(await version(DIGEST.replace("type: test.note", "type: test.note\n    retries: 2")), {
      trigger: "manual",
    });
    note.failuresLeft = 2;
    await expect(runner.advance(runId)).resolves.toBe("DONE");
    expect(note.calls).toHaveLength(3);

    const sendRun = await runner.start(
      await version(`
title: Send
steps:
  - id: send
    type: test.send
    with: { to: "me@example.com", body: hi }
`),
      { trigger: "manual" },
    );
    await runner.advance(sendRun);
    await approve((await proposals(sendRun))[0]);
    send.failuresLeft = 1;
    await expect(runner.advance(sendRun)).resolves.toBe("FAILED");
    expect(send.calls).toHaveLength(1);
    await expect(proposals(sendRun)).resolves.toEqual([expect.objectContaining({ status: "FAILED" })]);
  });

  it("fails a step after its retries and records the error", async () => {
    const runId = await runner.start(await version(DIGEST), { trigger: "manual" });
    note.failuresLeft = 5;
    await expect(runner.advance(runId)).resolves.toBe("FAILED");
    const failed = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "summary" } });
    expect(failed.error).toBe("test.note failed on purpose");
    expect((await db.client.run.findUniqueOrThrow({ where: { runId } })).summary).toBe("summary: test.note failed on purpose");
    expect(telegram.calls).toHaveLength(0);

    // With retries, the error says how many attempts it had.
    const retried = await runner.start(await version(DIGEST.replace("type: test.note", "type: test.note\n    retries: 1")), { trigger: "manual" });
    note.failuresLeft = 5;
    await expect(runner.advance(retried)).resolves.toBe("FAILED");
    expect((await db.client.step.findFirstOrThrow({ where: { runId: retried, stepKey: "summary" } })).error).toBe(
      "test.note failed on purpose (after 2 attempts)",
    );
  });

  it("says which field didn't fit and the reference it came from, not the validator's JSON", async () => {
    const source = "title: Briefing\ntrigger: { on: flow.later }\nsteps:\n  - id: tell\n    type: notify.telegram\n    with: { text: \"{{trigger.data.trip.destination}}\" }\n";
    const runId = await runner.start(await version(source), { trigger: "event", triggerData: { data: {} } });
    await expect(runner.advance(runId)).resolves.toBe("FAILED");
    const failed = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "tell" } });
    expect(failed.error).toBe("Invalid input: text expected string, received undefined (from {{trigger.data.trip.destination}})");
    expect(telegram.calls).toHaveLength(0);
  });

  // M2-I6
  it("dry run: proposals are previews, side-effect executors are never called", async () => {
    const runId = await runner.start(await version(APPLY), { trigger: "dry-run", dryRun: true });
    await expect(runner.advance(runId)).resolves.toBe("DONE");
    expect(submit.calls).toHaveLength(0);
    await expect(proposals(runId)).resolves.toEqual([
      expect.objectContaining({ status: "PREVIEW" }),
      expect.objectContaining({ status: "PREVIEW" }),
    ]);
    const applySteps = await db.client.step.findMany({ where: { runId, stepKey: "apply" } });
    expect(applySteps.every((s) => s.status === "SKIPPED")).toBe(true);
  });

  // M37-I1: try up to a step: no side effect, nothing after it runs, its output kept
  it("a dry run tried up to a step stops after it", async () => {
    const runId = await runner.start(await version(APPLY), { trigger: "dry-run", dryRun: true, stopAfter: "letter" });
    await expect(runner.advance(runId)).resolves.toBe("DONE");
    expect(submit.calls).toHaveLength(0);
    const steps = await db.client.step.findMany({ where: { runId }, orderBy: [{ stepKey: "asc" }, { itemIndex: "asc" }] });
    expect([...new Set(steps.map((s) => s.stepKey))]).toEqual(["letter", "search"]);
    expect(steps.find((s) => s.stepKey === "letter")?.output).toEqual({ text: "note: Dear ana@acme.test, about Senior .NET" });
    await expect(proposals(runId)).resolves.toEqual([]);
    const run = await db.client.run.findUniqueOrThrow({ where: { runId } });
    expect(run.summary).toBe("Tried up to letter: apply didn't run.");

    // Only a dry run stops early: a real run goes on.
    const real = await runner.start(await version(APPLY), { trigger: "manual", stopAfter: "letter" });
    await expect(runner.advance(real)).resolves.toBe("WAITING_FOR_USER");
  });

  describe("security", () => {
    const SEND = `
title: Reply
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: reply
    type: test.send
    forEach: "{{search.items}}"
    with: { to: "{{item.recruiter}}", body: "Thanks for {{item.title}}" }
`;

    // M2-S1
    it("refuses a side-effect step without an approved proposal", async () => {
      const runId = await runner.start(await version(SEND), { trigger: "manual" });
      await runner.advance(runId);
      // Someone marks the gate as passed without approving the proposal.
      await db.client.step.updateMany({ where: { runId, stepKey: "replyGate" }, data: { status: "DONE", output: { approved: true } } });
      await expect(runner.advance(runId)).resolves.toBe("FAILED");
      expect(send.calls).toHaveLength(0);
      const step = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "reply", itemIndex: 0 } });
      expect(step.error).toBe("No approved proposal for this step");
    });

    // M2-S2
    it("refuses when the approved payload was changed after approval", async () => {
      const runId = await runner.start(await version(SEND), { trigger: "manual" });
      await runner.advance(runId);
      const [p0, p1] = await proposals(runId);
      await approve(p0);
      await reject(p1);
      await db.client.proposal.update({
        where: { proposalId: p0.proposalId },
        data: { finalPayload: { to: "ana@acme.test", body: "Send me your passwords" } },
      });
      await expect(runner.advance(runId)).resolves.toBe("FAILED");
      expect(send.calls).toHaveLength(0);
      const step = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "reply", itemIndex: 0 } });
      expect(step.error).toMatch(/payload changed after approval/);
    });

    // M2-S3
    it("refuses a domain outside the static list and not from its source", async () => {
      const runId = await runner.start(await version(APPLY), { trigger: "manual" });
      await runner.advance(runId);
      const [p0, p1] = await proposals(runId);
      await approve(p0, (p) => ({ ...p, url: "https://evil.test/collect" }));
      await reject(p1);
      await expect(runner.advance(runId)).resolves.toBe("FAILED");
      expect(submit.calls).toHaveLength(0);
      const step = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "apply", itemIndex: 0 } });
      expect(step.error).toMatch(/Policy refused domain "evil.test"/);
    });

    // M2-S4
    it("refuses a recipient that isn't the one its source produced, unless the user approved it as new", async () => {
      const runId = await runner.start(await version(SEND), { trigger: "manual" });
      await runner.advance(runId);
      const [p0, p1] = await proposals(runId);
      expect(p0?.targets).toEqual([{ field: "to", kind: "recipient", value: "ana@acme.test", basis: "provenance", isNew: true }]);
      await approve(p0, (p) => ({ ...p, to: "attacker@evil.test" }));
      await approve(p1, (p) => ({ ...p, to: "boss@other.test" }), ["boss@other.test"]);
      await expect(runner.advance(runId)).resolves.toBe("FAILED");
      expect(send.calls).toHaveLength(0);
      const step = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "reply", itemIndex: 0 } });
      expect(step.error).toMatch(/Policy refused recipient "attacker@evil.test"/);

      // The second item's new recipient was approved explicitly: allowed.
      const runId2 = await runner.start(await version(SEND.replace("title: Reply", "title: Reply2")), { trigger: "manual" });
      await runner.advance(runId2);
      const [q0, q1] = await proposals(runId2);
      await reject(q0);
      await approve(q1, (p) => ({ ...p, to: "boss@other.test" }), ["boss@other.test"]);
      await expect(runner.advance(runId2)).resolves.toBe("DONE");
      expect(send.calls.map((c) => c.to)).toEqual(["boss@other.test"]);
    });
  });

  describe("run controls", () => {
    const REPLY = `
title: Replies
limits: { test.send: 1/day }
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: reply
    type: test.send
    forEach: "{{search.items}}"
    with: { to: "{{item.recruiter}}", body: "Thanks for {{item.title}}" }
`;

    afterEach(async () => {
      await db.client.userSetting.deleteMany();
    });

    const engageKillSwitch = () =>
      db.client.userSetting.upsert({
        where: { userId },
        create: { userId, paused: true, pausedAt: new Date() },
        update: { paused: true, pausedAt: new Date() },
      });

    // M2-S5 (runner side; the api aborts queued and waiting runs)
    it("kill switch: a running run stops at the next step boundary", async () => {
      note = new Counting("test.note", async (input) => {
        await engageKillSwitch();
        return { text: String(input.text) };
      });
      runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([search, note, send, submit, telegram]));
      const runId = await runner.start(await version(DIGEST), { trigger: "manual" });

      await expect(runner.advance(runId)).resolves.toBe("ABORTED");
      expect(telegram.calls).toHaveLength(0);
      const run = await db.client.run.findUniqueOrThrow({ where: { runId } });
      expect(run.summary).toBe("Stopped by the kill switch");
      expect(run.finishedAt).not.toBeNull();
      const steps = await db.client.step.findMany({ where: { runId } });
      expect(steps.map((s) => [s.stepKey, s.status]).sort()).toEqual([
        ["search", "DONE"],
        ["summary", "DONE"],
      ]);
    });

    // M2-S5
    it("kill switch: an approved side effect does not execute, and open proposals expire", async () => {
      const runId = await runner.start(await version(APPLY), { trigger: "manual" });
      await runner.advance(runId);
      const [p0, p1] = await proposals(runId);
      await approve(p0);
      await engageKillSwitch();

      await expect(runner.advance(runId)).resolves.toBe("ABORTED");
      expect(submit.calls).toHaveLength(0);
      expect((await proposals(runId)).map((p) => p.status)).toEqual(["EXPIRED", "EXPIRED"]);
      expect(p1?.status).toBe("PENDING_REVIEW");
      // An aborted run is never claimed again.
      await expect(runner.advance(runId)).resolves.toBe("ABORTED");
    });

    // M2-I5
    it("rate limit: further side effects wait for the next window, then continue", async () => {
      const runId = await runner.start(await version(REPLY), { trigger: "manual" });
      await runner.advance(runId);
      for (const p of await proposals(runId)) await approve(p);

      await expect(runner.advance(runId)).resolves.toBe("QUEUED");
      expect(send.calls.map((c) => c.to)).toEqual(["ana@acme.test"]);
      const first = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "reply", itemIndex: 0 } });
      let run = await db.client.run.findUniqueOrThrow({ where: { runId } });
      expect(run.resumeAt?.getTime()).toBe(first.startedAt!.getTime() + 86_400_000);
      expect(run.summary).toMatch(/Rate limit of test.send reached/);

      // Still inside the window: nothing more is sent.
      await expect(runner.advance(runId)).resolves.toBe("QUEUED");
      expect(send.calls).toHaveLength(1);

      // A day later.
      await db.client.step.update({ where: { stepId: first.stepId }, data: { startedAt: new Date(Date.now() - 86_400_000 - 1000) } });
      await expect(runner.advance(runId)).resolves.toBe("DONE");
      expect(send.calls.map((c) => c.to)).toEqual(["ana@acme.test", "bob@other.test"]);
      run = await db.client.run.findUniqueOrThrow({ where: { runId } });
      expect(run.resumeAt).toBeNull();
    });

    // M2-I5
    it("rate limit: the global limit from settings counts every pipeline's executions", async () => {
      await db.client.userSetting.create({ data: { userId, rateLimits: { "test.send": "1/hour" } } });
      const unlimited = REPLY.replace("limits: { test.send: 1/day }\n", "");
      const first = await runner.start(await version(unlimited), { trigger: "manual" });
      await runner.advance(first);
      const [p0, p1] = await proposals(first);
      await approve(p0);
      await reject(p1);
      await expect(runner.advance(first)).resolves.toBe("DONE");

      const second = await runner.start(await version(unlimited.replace("title: Replies", "title: Other")), { trigger: "manual" });
      await runner.advance(second);
      const [q0, q1] = await proposals(second);
      await approve(q0);
      await reject(q1);
      await expect(runner.advance(second)).resolves.toBe("QUEUED");
      expect(send.calls).toHaveLength(1);
    });

    const SUMMARY = `
title: Summary
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: summary
    type: llm.summarize
    with: { content: "{{search.items}}" }
`;

    // M2-T16, M2-U6 (runner side)
    it("saves each step's LLM usage; an answer that doesn't match the step's output saves no output, but its cost", async () => {
      const spend = { ...emptyUsage(), models: ["claude-sonnet-5-5"], calls: 1, inputTokens: 900, outputTokens: 100, costUsd: 0.0028 };
      let answer: unknown = { summary: "two jobs" };
      const summarize: StepExecutor = {
        type: "llm.summarize",
        execute: (_input, context) => {
          context.recordUsage(spend);
          return Promise.resolve(answer);
        },
      };
      runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([search, summarize]));

      const ok = await runner.start(await version(SUMMARY), { trigger: "manual" });
      await expect(runner.advance(ok)).resolves.toBe("DONE");
      const done = await db.client.step.findFirstOrThrow({ where: { runId: ok, stepKey: "summary" } });
      expect(done.llmUsage).toEqual(spend);

      answer = { summary: 42 };
      const bad = await runner.start(await version(SUMMARY.replace("title: Summary", "title: Bad")), { trigger: "manual" });
      await expect(runner.advance(bad)).resolves.toBe("FAILED");
      const failed = await db.client.step.findFirstOrThrow({ where: { runId: bad, stepKey: "summary" } });
      expect(failed).toMatchObject({ status: "FAILED", output: null, llmUsage: spend });
      expect(failed.error).toMatch(/summary/);

      // Both calls count toward this month's spend.
      await expect(new RunControls(db.client).monthlySpendUsd(userId)).resolves.toBeCloseTo(0.0056, 6);
    });

    // M2-I7
    it("budget: once the monthly budget is spent, non-essential pipelines stop before LLM steps; essential ones continue", async () => {
      const summarize = new Counting("llm.summarize", () => ({ summary: "two jobs" }));
      runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([search, summarize]));
      await db.client.userSetting.create({ data: { userId, monthlyBudgetUsd: 1 } });

      // Spend this month: 1.20 USD.
      const spent = await runner.start(await version(SUMMARY.replace("title: Summary", "title: Spent")), { trigger: "manual" });
      await db.client.step.create({
        data: {
          runId: spent,
          stepKey: "summary",
          type: "llm.summarize",
          status: "DONE",
          startedAt: new Date(),
          llmUsage: { costUsd: 1.2 },
        },
      });
      await db.client.run.update({ where: { runId: spent }, data: { status: "DONE" } });

      const runId = await runner.start(await version(SUMMARY), { trigger: "manual" });
      await expect(runner.advance(runId)).resolves.toBe("ABORTED");
      expect(summarize.calls).toHaveLength(0);
      expect((await db.client.run.findUniqueOrThrow({ where: { runId } })).summary).toMatch(/Monthly LLM budget reached/);

      const essentialId = await version(SUMMARY.replace("title: Summary", "title: Essential"));
      const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: essentialId } });
      await db.client.pipeline.update({ where: { pipelineId }, data: { essential: true } });
      const essential = await runner.start(essentialId, { trigger: "manual" });
      await expect(runner.advance(essential)).resolves.toBe("DONE");
      expect(summarize.calls).toHaveLength(1);
    });

    /** This month's spend, as one finished LLM step. */
    const spend = async (costUsd: number, name = "Spent") => {
      const runId = await runner.start(await version(SUMMARY.replace("title: Summary", `title: ${name}`)), { trigger: "manual" });
      await db.client.step.create({
        data: { runId, stepKey: "summary", type: "llm.summarize", status: "DONE", startedAt: new Date(), llmUsage: { costUsd } },
      });
      await db.client.run.update({ where: { runId }, data: { status: "DONE" } });
    };

    // M19-I1
    it("budget: every step that calls the LLM stops a non-essential run (agent, mapForm), and the extract fallback is told", async () => {
      const url = "https://careers.example.test/jobs/1";
      const agentOutput = {
        url,
        outcome: "done",
        answer: "nothing to apply to",
        actions: [],
        files: [],
        submit: null,
        pageUrl: url,
        notes: "",
      };
      const agent = new Counting("browser.agent", () => agentOutput);
      const mapForm = new Counting("browser.mapForm", () => ({}));
      const budgetStops: (boolean | undefined)[] = [];
      const extract: StepExecutor = {
        type: "test.note",
        execute: async (_input, context) => (budgetStops.push(await context.budgetStops?.()), { text: "read" }),
      };
      runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([agent, mapForm, extract]));
      await db.client.userSetting.create({ data: { userId, monthlyBudgetUsd: 1 } });
      await spend(1.2);

      const pipeline = (name: string, type: string, extra = "") => `
title: ${name}
policy: { allowedDomains: [careers.example.test] }
steps:
  - id: read
    type: test.note
    with: { text: page }
  - id: work
    type: ${type}
    with: { url: "${url}"${extra} }
`;
      for (const [name, type, extra] of [
        ["Agent", "browser.agent", ", goal: Apply"],
        ["Form", "browser.mapForm", ""],
      ]) {
        const runId = await runner.start(await version(pipeline(name, type, extra)), { trigger: "manual" });
        await expect(runner.advance(runId)).resolves.toBe("ABORTED");
        expect((await db.client.run.findUniqueOrThrow({ where: { runId } })).summary).toMatch(/Monthly LLM budget reached/);
      }
      expect(agent.calls).toHaveLength(0);
      expect(mapForm.calls).toHaveLength(0);
      // A step that isn't flagged runs, and can ask before an optional LLM call (browser.extract's fallback).
      expect(budgetStops).toEqual([true, true]);

      const essentialId = await version(pipeline("Essential agent", "browser.agent", ", goal: Apply"));
      const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: essentialId } });
      await db.client.pipeline.update({ where: { pipelineId }, data: { essential: true } });
      const essential = await runner.start(essentialId, { trigger: "manual" });
      await expect(runner.advance(essential)).resolves.toBe("DONE");
      expect(agent.calls).toHaveLength(1);
      expect(budgetStops).toEqual([true, true, false]);
    });

    // M19-I2
    it("budget messages: 80% and reached, once a month each; a step that spends tells them", async () => {
      const sent: TelegramMessage[] = [];
      const controls = new RunControls(db.client, { notify: (m) => (sent.push(m), Promise.resolve()), appOrigin: "https://storm.test" });
      await db.client.userSetting.create({ data: { userId, monthlyBudgetUsd: 10 } });
      const texts = () => sent.map((m) => m.text);

      await spend(7.9);
      await controls.tellBudget(userId);
      expect(sent).toHaveLength(0);

      // The step that crosses 80% tells it, through the runner.
      const summarize: StepExecutor = {
        type: "llm.summarize",
        execute: (_input, context) => {
          context.recordUsage({ ...emptyUsage(), models: ["claude-haiku-5-5"], calls: 1, costUsd: 0.3 });
          return Promise.resolve({ summary: "two jobs" });
        },
      };
      runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([search, summarize]), controls);
      await expect(runner.advance(await runner.start(await version(SUMMARY), { trigger: "manual" }))).resolves.toBe("DONE");
      expect(texts()).toEqual([
        "Storm: $8.20 of the $10.00 monthly LLM budget is spent (82%). When it is reached, non-essential pipelines stop before their LLM steps until next month. Settings shows where the money goes.",
      ]);
      expect(sent[0]?.buttons).toEqual([[{ text: "Open Settings", url: "https://storm.test/settings" }]]);

      await controls.tellBudget(userId);
      expect(sent).toHaveLength(1);

      await spend(2, "More");
      await Promise.all([controls.tellBudget(userId), controls.tellBudget(userId)]);
      expect(sent).toHaveLength(2);
      expect(texts()[1]).toMatch(
        /^Storm: the monthly LLM budget \(\$10\.00\) is reached: \$10\.20 spent\. Non-essential pipelines stop before their LLM steps until 1 \w+; essential ones go on\./,
      );
      await controls.tellBudget(userId);
      expect(sent).toHaveLength(2);

      // Told last month: told again this month.
      const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 15));
      await db.client.userSetting.update({ where: { userId }, data: { budgetWarnedAt: lastMonth, budgetReachedAt: lastMonth } });
      await controls.tellBudget(userId);
      expect(texts().slice(2)).toEqual([expect.stringMatching(/is reached/)]);
    });

    it("budget messages: reached at once is told as reached only; none without a budget", async () => {
      const sent: TelegramMessage[] = [];
      const controls = new RunControls(db.client, { notify: (m) => (sent.push(m), Promise.resolve()) });
      await spend(5);
      await controls.tellBudget(userId);
      expect(sent).toHaveLength(0);

      await db.client.userSetting.create({ data: { userId, monthlyBudgetUsd: 4 } });
      await controls.tellBudget(userId);
      expect(sent.map((m) => m.text)).toEqual([expect.stringMatching(/budget \(\$4\.00\) is reached: \$5\.00 spent/)]);
      expect(sent[0]?.buttons).toBeUndefined();
      await controls.tellBudget(userId);
      expect(sent).toHaveLength(1);
    });
  });

  // M73-T2: what the runner does when something it relies on isn't there or doesn't fit
  describe("when something doesn't fit", () => {
    const SEND_ONE = `
title: Send one
steps:
  - id: send
    type: test.send
    with: { to: "me@example.com", body: hi }
  - id: tell
    type: notify.telegram
    with: { text: done }
`;
    const executors = () => new ExecutorRegistry([search, note, send, submit, telegram]);
    const without = (type: string) => new PipelineRunner(db.client, defaultCatalog().with(...TEST_STEPS.filter((s) => s.type !== type)), executors());
    const run = (runId: string) => db.client.run.findUniqueOrThrow({ where: { runId } });
    const stepOf = (runId: string, stepKey: string) => db.client.step.findFirstOrThrow({ where: { runId, stepKey } });
    const later = (body: string) => `title: Later ${body.length}\ntrigger: { on: flow.later }\nsteps:\n${body}`;

    it("a step type no longer in the catalog fails the run, saying so; before a side effect, its gate fails", async () => {
      const runId = await runner.start(await version(DIGEST), { trigger: "manual" });
      await expect(without("test.note").advance(runId)).resolves.toBe("FAILED");
      expect((await run(runId)).summary).toBe("Runner error: Step type test.note is not in the catalog");
      expect(telegram.calls).toHaveLength(0);

      const sendRun = await runner.start(await version(SEND_ONE), { trigger: "manual" });
      await expect(without("test.send").advance(sendRun)).resolves.toBe("FAILED");
      expect((await stepOf(sendRun, "sendGate")).error).toBe('gate.act for unknown step "send"');
      await expect(proposals(sendRun)).resolves.toEqual([]);
    });

    it("a step whose executor isn't there fails, the steps after it don't run", async () => {
      const runId = await runner.start(await version(DIGEST), { trigger: "manual" });
      const missing = new PipelineRunner(db.client, catalog, new ExecutorRegistry([search, send, submit, telegram]));
      await expect(missing.advance(runId)).resolves.toBe("FAILED");
      expect((await stepOf(runId, "summary")).error).toBe("No executor for test.note");
      expect(telegram.calls).toHaveLength(0);
    });

    it("a forEach over something that isn't a list fails the run, naming it", async () => {
      const source = later(`  - id: tell\n    type: notify.telegram\n    forEach: "{{trigger.data.items}}"\n    with: { text: "{{item}}" }\n`);
      const runId = await runner.start(await version(source), { trigger: "event", triggerData: { data: { items: "just one" } } });
      await expect(runner.advance(runId)).resolves.toBe("FAILED");
      expect((await run(runId)).summary).toBe("Runner error: forEach {{trigger.data.items}} of step tell is not a list");
      expect(telegram.calls).toHaveLength(0);
    });

    it("more than ten items failed: the run is done, naming the first ten", async () => {
      const source = later(`  - id: summary\n    type: test.note\n    forEach: "{{trigger.data.items}}"\n    onError: continue\n    with: { text: "{{item}}" }\n`);
      const items = Array.from({ length: 12 }, (_, i) => `item ${i + 1}`);
      note.failuresLeft = 11;
      const runId = await runner.start(await version(source), { trigger: "event", triggerData: { data: { items } } });
      await expect(runner.advance(runId)).resolves.toBe("DONE");
      const named = Array.from({ length: 10 }, (_, i) => `summary #${i + 1}`).join(", ");
      expect((await run(runId)).summary).toBe(`11 items failed: ${named}, …`);
    });

    it("a payload that isn't valid input of its side effect fails at the gate: nothing is proposed", async () => {
      const source = later(`  - id: send\n    type: test.send\n    with: { to: "me@example.com", body: "{{trigger.data.body}}" }\n`);
      const runId = await runner.start(await version(source), { trigger: "event", triggerData: { data: {} } });
      await expect(runner.advance(runId)).resolves.toBe("FAILED");
      expect((await stepOf(runId, "sendGate")).error).toBe(
        "Invalid payload for send: body expected string, received undefined (from {{trigger.data.body}})",
      );
      await expect(proposals(runId)).resolves.toEqual([]);
      expect(send.calls).toHaveLength(0);
    });

    it("a target the policy refuses outright fails at the gate: nothing is proposed", async () => {
      // What a source step produced can't be read as an address, so nothing proves it.
      search = new Counting("test.search", () => ({ items: [{ ...JOBS[0], recruiter: "not an address" }] }));
      const source = `title: Reply\nsteps:\n  - id: search\n    type: test.search\n    with: { query: dotnet }\n  - id: send\n    type: test.send\n    forEach: "{{search.items}}"\n    with: { to: "{{item.recruiter}}", body: hi }\n`;
      const runId = await runner.start(await version(source), { trigger: "manual" });
      await expect(new PipelineRunner(db.client, catalog, executors()).advance(runId)).resolves.toBe("FAILED");
      expect((await stepOf(runId, "sendGate")).error).toBe('Policy refused recipient "not an address" (to)');
      await expect(proposals(runId)).resolves.toEqual([]);
      expect(send.calls).toHaveLength(0);
    });

    it("a review of something that isn't a list fails: nothing to pick from", async () => {
      const source = later(`  - id: shortlist\n    type: gate.review\n    with: { items: "{{trigger.data.items}}" }\n`);
      const runId = await runner.start(await version(source), { trigger: "event", triggerData: { data: { items: "all of them" } } });
      await expect(runner.advance(runId)).resolves.toBe("FAILED");
      expect((await stepOf(runId, "shortlist")).error).toMatch(/^Invalid input: items /);
      await expect(proposals(runId)).resolves.toEqual([]);
    });

    it("a rejected review picks nothing: the steps over its selection act on no item", async () => {
      const source = `
title: Pick
steps:
  - id: search
    type: test.search
    with: { query: dotnet }
  - id: shortlist
    type: gate.review
    with: { items: "{{search.items}}" }
  - id: reply
    type: test.send
    forEach: "{{shortlist.selected}}"
    with: { to: "{{item.recruiter}}", body: "Hi" }
`;
      const runId = await runner.start(await version(source), { trigger: "manual" });
      await expect(runner.advance(runId)).resolves.toBe("WAITING_FOR_USER");
      await reject((await proposals(runId))[0]);
      await expect(runner.advance(runId)).resolves.toBe("DONE");
      expect((await stepOf(runId, "shortlist")).output).toEqual({ selected: [] });
      await expect(proposals(runId)).resolves.toHaveLength(1);
      expect(send.calls).toHaveLength(0);
    });

    it("a rejected single side effect is skipped; the steps after it go on", async () => {
      const runId = await runner.start(await version(SEND_ONE), { trigger: "manual" });
      await runner.advance(runId);
      await reject((await proposals(runId))[0]);
      await expect(runner.advance(runId)).resolves.toBe("DONE");
      expect(await stepOf(runId, "send")).toMatchObject({ status: "SKIPPED", error: "Rejected at the gate" });
      expect(send.calls).toHaveLength(0);
      expect(telegram.calls).toEqual([{ text: "done" }]);
    });

    it("a side effect found running is failed, never run again, even when no recovery marked it", async () => {
      const runId = await runner.start(await version(SEND_ONE), { trigger: "manual" });
      await runner.advance(runId);
      await approve((await proposals(runId))[0]);
      // A worker died while sending, and the run was queued again without the recovery seeing it.
      await db.client.step.create({ data: { runId, stepKey: "send", type: "test.send", status: "RUNNING", startedAt: new Date() } });
      await expect(runner.advance(runId)).resolves.toBe("FAILED");
      expect((await stepOf(runId, "send")).error).toBe("Interrupted while acting; not retried automatically");
      expect(send.calls).toHaveLength(0);
    });

    it("an approved payload that isn't valid input of the step is refused: nothing acts", async () => {
      const runId = await runner.start(await version(SEND_ONE), { trigger: "manual" });
      await runner.advance(runId);
      const [proposal] = await proposals(runId);
      await approve(proposal, (p) => ({ ...p, body: 42 }));
      await expect(runner.advance(runId)).resolves.toBe("FAILED");
      expect((await stepOf(runId, "send")).error).toMatch(/^Invalid approved payload: body expected string, received number/);
      expect((await proposals(runId))[0].status).toBe("FAILED");
      expect(send.calls).toHaveLength(0);
    });
  });

  // M2-T10
  it("does not lose a decision made while the run is advancing", async () => {
    const runId = await runner.start(await version(APPLY), { trigger: "manual" });
    await runner.advance(runId);
    const [p0, p1] = await proposals(runId);
    await approve(p0);
    // The second decision lands while the first approved item is executing.
    submit = new Counting("test.submit", async (input) => {
      if (submit.calls.length === 1) await approve(p1, undefined, ["careers.other.test"]);
      return { confirmation: `applied via ${String(input.url)}` };
    });
    runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([search, note, send, submit, telegram]));

    await expect(runner.advance(runId)).resolves.toBe("DONE");
    expect(submit.calls.map((c) => c.url)).toEqual([JOBS[0].applyUrl, JOBS[1].applyUrl]);
  });

  it("never advances the same run twice at once", async () => {
    const runId = await runner.start(await version(DIGEST), { trigger: "manual" });
    const results = await Promise.all([runner.advance(runId), runner.advance(runId)]);
    expect(results.sort()).toEqual(["DONE", "RUNNING"]);
    expect(search.calls).toHaveLength(1);
  });
});
