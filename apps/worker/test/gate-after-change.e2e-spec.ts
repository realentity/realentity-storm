import { payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { RunControls } from "../src/runner/run-controls";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { catalog, compiler, Counting, createVersion } from "./support/test-steps";

/** A reply to `to`, and an application at `url`: each target is on the pipeline's lists because the step names it. */
const source = (to: string, url: string, body = "Hi") => `
title: Reply
steps:
  - id: send
    type: test.send
    with: { to: ${to}, body: "${body}" }
  - id: apply
    type: test.submit
    with: { url: "${url}", letter: "${body}" }
`;

// M73-T4: a gate approved after its pipeline was saved again: the run acts by its version, never past the lists now
describe("a gate approved after its pipeline changed", () => {
  let db: PrismaConnection;
  let userId: string;
  let send: Counting;
  let submit: Counting;
  let runner: PipelineRunner;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(() => {
    send = new Counting("test.send", () => ({ messageId: "m-1" }));
    submit = new Counting("test.submit", () => ({ confirmation: "c-1" }));
    runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([send, submit]), new RunControls(db.client));
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  /** The pipeline saved again, as the api's save does: its next version, the current one. */
  async function saveAgain(versionId: string, text: string): Promise<void> {
    const before = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
    const compiled = compiler.compileText(text);
    if (!compiled.ok) throw new Error(compiled.errors.map((e) => e.message).join("\n"));
    const definition = {
      ...compiled.definition,
      app: (before.definition as { app: string }).app,
      refs: (before.definition as { refs: unknown }).refs,
    };
    const next = await db.client.pipelineVersion.create({
      data: {
        pipelineId: before.pipelineId,
        version: before.version + 1,
        definition: definition as unknown as Prisma.InputJsonValue,
        policy: compiled.policy as unknown as Prisma.InputJsonValue,
        savedAt: new Date(),
      },
    });
    await db.client.pipeline.update({ where: { pipelineId: before.pipelineId }, data: { currentVersionId: next.pipelineVersionId } });
  }

  async function approve(runId: string, stepKey: string) {
    const proposal = await db.client.proposal.findFirstOrThrow({ where: { runId, stepKey } });
    const payload = proposal.originalPayload as Prisma.InputJsonValue;
    await db.client.proposal.update({
      where: { proposalId: proposal.proposalId },
      data: { status: "APPROVED", finalPayload: payload, payloadHash: payloadHash(payload) },
    });
  }

  const step = async (runId: string, stepKey: string) =>
    db.client.step.findFirstOrThrow({ where: { runId, stepKey }, select: { status: true, error: true } });

  it("a recipient taken off since: the send is refused, saying so; nothing goes out", async () => {
    const v1 = await createVersion(db.client, userId, source("bob@acme.test", "https://jobs.example.org/apply"));
    const runId = await runner.start(v1, { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    // The user changed whom it writes to: Bob is on no list of the pipeline now.
    await saveAgain(v1, source("ana@acme.test", "https://jobs.example.org/apply"));

    await approve(runId, "send");
    expect(await runner.advance(runId)).toBe("FAILED");
    expect(send.calls).toEqual([]);
    expect(await step(runId, "send")).toEqual({
      status: "FAILED",
      error: `Policy refused recipient "bob@acme.test" (to): taken off the pipeline's policy since this run started`,
    });
    expect((await db.client.proposal.findFirstOrThrow({ where: { runId, stepKey: "send" } })).status).toBe("FAILED");
  });

  it("a domain taken off since: the submit is refused the same way", async () => {
    const v1 = await createVersion(db.client, userId, source("bob@acme.test", "https://jobs.example.org/apply"));
    const runId = await runner.start(v1, { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId, "send");
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await saveAgain(v1, source("bob@acme.test", "https://careers.example.net/apply"));

    await approve(runId, "apply");
    expect(await runner.advance(runId)).toBe("FAILED");
    expect(send.calls).toHaveLength(1);
    expect(submit.calls).toEqual([]);
    expect(await step(runId, "apply")).toEqual({
      status: "FAILED",
      error: `Policy refused domain "jobs.example.org" (url): taken off the pipeline's policy since this run started`,
    });
  });

  it("a gate made after the save checks by the lists now: one for a domain taken off is refused, saying so", async () => {
    const v1 = await createVersion(db.client, userId, source("bob@acme.test", "https://jobs.example.org/apply"));
    const runId = await runner.start(v1, { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await saveAgain(v1, source("bob@acme.test", "https://careers.example.net/apply"));

    // The reply goes out (Bob is still on the lists); the application's gate is made now.
    await approve(runId, "send");
    expect(await runner.advance(runId)).toBe("FAILED");
    expect(send.calls).toHaveLength(1);
    expect(await step(runId, "applyGate")).toEqual({
      status: "FAILED",
      error: `Policy refused domain "jobs.example.org" (url): taken off the pipeline's policy since this run started`,
    });
  });

  it("a save that keeps the lists changes nothing: the run sends what was approved, by its version", async () => {
    const v1 = await createVersion(db.client, userId, source("bob@acme.test", "https://jobs.example.org/apply"));
    const runId = await runner.start(v1, { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await saveAgain(v1, source("bob@acme.test", "https://jobs.example.org/apply", "Hello"));

    await approve(runId, "send");
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId, "apply");
    expect(await runner.advance(runId)).toBe("DONE");
    expect(send.calls).toEqual([{ to: "bob@acme.test", body: "Hi" }]);
    expect(submit.calls).toEqual([{ url: "https://jobs.example.org/apply", letter: "Hi" }]);
  });
});
