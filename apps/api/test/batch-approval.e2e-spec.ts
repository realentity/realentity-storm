import { payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { QUEUES } from "@realentity/storm-queue";
import { type BatchDecisionView, type PipelineDetailView } from "@realentity/storm-shared";
import { defaultCatalog, type StepDefinition } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import type request from "supertest";
import { z } from "zod";
import { freeName } from "./support/names";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

const TEST_STEPS: StepDefinition[] = [
  {
    type: "test.search",
    description: "returns people",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ query: z.string() }),
    output: z.object({ items: z.array(z.object({ to: z.string() })) }),
  },
  {
    type: "test.send",
    description: "sends a message",
    sideEffect: true,
    saasSafe: true,
    targets: { to: "recipient" },
    input: z.object({ to: z.string(), body: z.string() }),
    output: z.object({ messageId: z.string() }),
  },
];

const SEND = `
title: Batch
steps:
  - id: search
    type: test.search
    with: { query: people }
  - id: shortlist
    type: gate.review
    with: { items: "{{search.items}}" }
  - id: reply
    type: test.send
    forEach: "{{shortlist.selected}}"
    with: { to: "{{item.to}}", body: "Hi" }
`;

const RECIPIENTS = ["ana@acme.test", "bob@acme.test", "cy@acme.test"];

// M53-T1, T4 (I1's api part): one gate step's proposals decided at once
describe("a batch of proposals", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    api = await createTestApp({ catalog: defaultCatalog().with(...TEST_STEPS) });
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    // M77-T3c1: the small Apps its pipelines were saved in.
    await db.client.app.deleteMany({ where: { kind: "USER" } });
    await db.client.user.deleteMany({ where: { email: { startsWith: "other-" } } });
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  /** A run waiting at a forEach's gate: one gate step row and one proposal per item, as the worker leaves them. */
  async function waiting(fromData = false): Promise<{ runId: string; ids: string[] }> {
    const pipeline = (
      await agent
        .post("/api/pipelines")
        .send(inApp(await freeName(db, SEND)))
        .expect(201)
    ).body as PipelineDetailView;
    const run = await db.client.run.create({
      data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, trigger: "manual", status: "WAITING_FOR_USER" },
    });
    const ids: string[] = [];
    for (const [index, to] of RECIPIENTS.entries()) {
      const gate = await db.client.step.create({
        data: { runId: run.runId, stepKey: "replyGate", itemIndex: index, type: "gate.act", status: "WAITING", startedAt: new Date() },
      });
      const proposal = await db.client.proposal.create({
        data: {
          userId,
          runId: run.runId,
          stepId: gate.stepId,
          stepKey: "reply",
          itemIndex: index,
          status: "PENDING_REVIEW",
          target: to,
          // M59-T5: as the worker marks a target from an App's data the App hasn't approved before.
          ...(fromData ? { targets: [{ field: "to", kind: "recipient", value: to, basis: null, isNew: true, from: "candidate" }] } : {}),
          originalPayload: { to, body: "Hi" },
        },
      });
      ids.push(proposal.proposalId);
    }
    return { runId: run.runId, ids };
  }

  const runJobs = (runId: string) =>
    db.client.$queryRaw<unknown[]>`SELECT 1 FROM pgboss.job WHERE name LIKE ${`${QUEUES.runs}%`} AND data->>'runId' = ${runId}`;

  it("approves some and rejects the rest at once, each as proposed; the run goes on once", async () => {
    const { runId, ids } = await waiting();
    const decided = (
      await agent
        .post("/api/proposals/batch")
        .send({ approve: [ids[0], ids[1]], reject: [ids[2]], reason: "not this one" })
        .expect(200)
    ).body as BatchDecisionView;
    expect(decided).toEqual({ approved: 2, rejected: 1 });

    const rows = await db.client.proposal.findMany({ where: { runId }, include: { decision: true }, orderBy: { itemIndex: "asc" } });
    expect(rows.map((p) => [p.status, p.decision?.kind, p.decision?.reason ?? null])).toEqual([
      ["APPROVED", "APPROVED", null],
      ["APPROVED", "APPROVED", null],
      ["REJECTED", "REJECTED", "not this one"],
    ]);
    // Each executes exactly what it proposed, under its own hash.
    expect(rows[0].finalPayload).toEqual(rows[0].originalPayload);
    expect(rows[0].payloadHash).toBe(payloadHash(rows[0].originalPayload));
    expect(await runJobs(runId)).toHaveLength(1);
  });

  it("decides nothing when one was decided already, or belongs to another run", async () => {
    const first = await waiting();
    const other = await waiting();
    await agent.post(`/api/proposals/${first.ids[1]}/reject`).send({}).expect(200);
    await agent.post("/api/proposals/batch").send({ approve: first.ids }).expect(409);
    expect(await db.client.proposal.count({ where: { runId: first.runId, status: "APPROVED" } })).toBe(0);

    const mixed = await agent
      .post("/api/proposals/batch")
      .send({ approve: [first.ids[0], other.ids[0]] })
      .expect(400);
    expect((mixed.body as { message: string }).message).toBe("A batch is the proposals of one step of one run");
    await agent
      .post("/api/proposals/batch")
      .send({ approve: [first.ids[0]], reject: [first.ids[0]] })
      .expect(400);
    await agent.post("/api/proposals/batch").send({}).expect(400);
  });

  it("decides nothing when one of them is another user's", async () => {
    const { runId, ids } = await waiting();
    const stranger = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    await db.client.proposal.update({ where: { proposalId: ids[2] }, data: { userId: stranger.userId } });
    const refused = await agent.post("/api/proposals/batch").send({ approve: [ids[0], ids[1]], reject: [ids[2]] }).expect(404);
    expect((refused.body as { message: string }).message).toBe("Some of these proposals aren't there");
    expect(await db.client.proposal.count({ where: { runId, status: "PENDING_REVIEW" } })).toBe(3);
    expect(await runJobs(runId)).toHaveLength(0);
  });

  it("two batches at the same moment: one decides them all, the other nothing; the run goes on once", async () => {
    const { runId, ids } = await waiting();
    const responses = await Promise.all([
      agent.post("/api/proposals/batch").send({ approve: ids }),
      agent.post("/api/proposals/batch").send({ reject: ids }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const won = responses.find((r) => r.status === 200)!.body as BatchDecisionView;
    const rows = await db.client.proposal.findMany({ where: { runId }, include: { decision: true } });
    expect(new Set(rows.map((p) => p.status))).toEqual(new Set([won.approved > 0 ? "APPROVED" : "REJECTED"]));
    expect(rows.every((p) => p.decision !== null)).toBe(true);
    expect(await db.client.decision.count({ where: { proposalId: { in: ids } } })).toBe(3);
    expect(await runJobs(runId)).toHaveLength(1);
  });

  // M59-T5
  it("approves a target from an App's data, not approved before, only ticked: one left unticked refuses it all", async () => {
    const { runId, ids } = await waiting(true);
    const refused = await agent
      .post("/api/proposals/batch")
      .send({ approve: ids, approveNewTargets: ["ana@acme.test", "bob@acme.test"] })
      .expect(400);
    expect((refused.body as { message: string }).message).toBe(
      "Not approved before: cy@acme.test (from a candidate, written by a pipeline). Tick it to approve it",
    );
    const alone = await agent.post(`/api/proposals/${ids[0]}/approve`).send({}).expect(400);
    expect((alone.body as { message: string }).message).toBe(
      "Not approved before: ana@acme.test (from a candidate, written by a pipeline). Tick it to approve it",
    );
    expect(await db.client.proposal.count({ where: { runId, status: "APPROVED" } })).toBe(0);

    // Rejecting needs no tick; the ones approved are ticked.
    await agent
      .post("/api/proposals/batch")
      .send({ approve: [ids[0], ids[1]], reject: [ids[2]], approveNewTargets: ["ANA@acme.test", "bob@acme.test"] })
      .expect(200);
    expect((await db.client.proposal.findMany({ where: { runId }, orderBy: { itemIndex: "asc" } })).map((p) => [p.status, p.approvedNewTargets])).toEqual([
      ["APPROVED", ["ana@acme.test", "bob@acme.test"]],
      ["APPROVED", ["ana@acme.test", "bob@acme.test"]],
      ["REJECTED", []],
    ]);

    // Alone, ticked; or edited to another address, which is an edit's new target, not this one.
    const other = await waiting(true);
    await agent.post(`/api/proposals/${other.ids[0]}/approve`).send({ approveNewTargets: ["ana@acme.test"] }).expect(200);
    await agent
      .post(`/api/proposals/${other.ids[1]}/approve`)
      .send({ payload: { to: "dee@acme.test", body: "Hi" }, approveNewTargets: ["dee@acme.test"] })
      .expect(200);
  });
});
