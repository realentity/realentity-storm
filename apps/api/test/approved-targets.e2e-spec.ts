import { approvedTargets, createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type ApprovedTargetView, type PipelineDetailView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";

// M59-T5: an App's approved addresses, listed on its page and forgotten there
describe("an App's approved targets", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.user.deleteMany({ where: { email: { startsWith: "other-" } } });
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const app = async (title: string) =>
    (await agent.post("/api/apps").send({ source: `title: ${title}\ntypes:\n  lead:\n    key: email\n    fields:\n      email: { type: email, required: true }\npages:\n  - list: lead\n` }).expect(201))
      .body as AppDetailView;

  /** A proposal of a run of a pipeline in the App, as a gate leaves it. */
  async function proposal(appId: string): Promise<{ proposalId: string; runId: string }> {
    const pipeline = (
      await agent
        .post("/api/pipelines")
        .send({ source: `title: Write ${randomUUID()}\napp: ${(await db.client.app.findUniqueOrThrow({ where: { appId } })).acronym}\nsteps:\n  - id: tell\n    type: notify.telegram\n    with: { text: hi }\n` })
        .expect(201)
    ).body as PipelineDetailView;
    const run = await db.client.run.create({ data: { userId, pipelineVersionId: pipeline.current!.pipelineVersionId, trigger: "manual", status: "DONE" } });
    const gate = await db.client.step.create({ data: { runId: run.runId, stepKey: "tellGate", type: "gate.act", status: "DONE" } });
    const made = await db.client.proposal.create({
      data: { userId, runId: run.runId, stepId: gate.stepId, stepKey: "tell", status: "DONE", target: "x", originalPayload: {} },
    });
    return { proposalId: made.proposalId, runId: run.runId };
  }

  it("lists them, the latest first, with the run that first approved each; one forgotten is gone", async () => {
    const leads = await app("Leads");
    expect((await agent.get(`/api/apps/${leads.appId}/approved-targets`).expect(200)).body).toEqual([]);
    const first = await proposal(leads.appId);
    await approvedTargets.keep(db.client, { userId }, leads.appId, first.proposalId, [{ kind: "recipient", value: "ana@client.example" }]);
    const second = await proposal(leads.appId);
    await approvedTargets.keep(db.client, { userId }, leads.appId, second.proposalId, [{ kind: "domain", value: "site.example.com" }]);

    const listed = (await agent.get(`/api/apps/${leads.appId}/approved-targets`).expect(200)).body as ApprovedTargetView[];
    expect(listed).toMatchObject([
      { kind: "domain", value: "site.example.com", runId: second.runId },
      { kind: "recipient", value: "ana@client.example", runId: first.runId },
    ]);
    expect(listed[0].firstApprovedAt).toBe(listed[0].lastApprovedAt);

    // Its run deleted: kept, without it.
    await db.client.run.delete({ where: { runId: first.runId } });
    expect(((await agent.get(`/api/apps/${leads.appId}/approved-targets`).expect(200)).body as ApprovedTargetView[])[1]).toMatchObject({ value: "ana@client.example", runId: null });

    await agent.delete(`/api/apps/${leads.appId}/approved-targets/${listed[0].approvedTargetId}`).expect(204);
    await agent.delete(`/api/apps/${leads.appId}/approved-targets/${listed[0].approvedTargetId}`).expect(404);
    expect(((await agent.get(`/api/apps/${leads.appId}/approved-targets`).expect(200)).body as ApprovedTargetView[]).map((t) => t.value)).toEqual(["ana@client.example"]);
  });

  it("only the App's own, only the user's: another App's id, another user's App or one that isn't there is refused", async () => {
    const leads = await app("Leads");
    const clients = await app("Clients");
    const { proposalId } = await proposal(leads.appId);
    await approvedTargets.keep(db.client, { userId }, leads.appId, proposalId, [{ kind: "recipient", value: "ana@client.example" }]);
    const [ana] = (await agent.get(`/api/apps/${leads.appId}/approved-targets`).expect(200)).body as ApprovedTargetView[];
    expect((await agent.get(`/api/apps/${clients.appId}/approved-targets`).expect(200)).body).toEqual([]);
    await agent.delete(`/api/apps/${clients.appId}/approved-targets/${ana.approvedTargetId}`).expect(404);

    const stranger = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    const theirs = await db.client.app.create({ data: { userId: stranger.userId, name: "Theirs", acronym: "theirs" } });
    await agent.get(`/api/apps/${theirs.appId}/approved-targets`).expect(404);
    await agent.delete(`/api/apps/${theirs.appId}/approved-targets/${ana.approvedTargetId}`).expect(404);
    await agent.get(`/api/apps/${randomUUID()}/approved-targets`).expect(404);
    expect((await agent.get(`/api/apps/${leads.appId}/approved-targets`).expect(200)).body).toHaveLength(1);
  });
});
