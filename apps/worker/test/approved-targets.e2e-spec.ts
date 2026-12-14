import { payloadHash } from "@realentity/storm-crypto";
import { approvedTargets, createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle, type TargetView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, type StepContext } from "../src/runner/step-executor";
import { ReadStep } from "../src/steps/entity-steps";
import { catalog, Counting, createVersion } from "./support/test-steps";
import { appWithTypes, saveItems } from "./support/type-ids";

jest.setTimeout(60_000);

/** An App whose candidates a pipeline writes (from emails): their addresses are data, not the user's. */
const appSource = (title: string) => `title: ${title}
acronym: ${acronymFromTitle(title)}
types:
  candidate:
    key: email
    fields:
      email: { type: email, required: true }
      name: { type: text }
      site: { type: url }
pages:
  - list: candidate
`;

/** Writes to each candidate: a target from data, approved once in Storm, then known to the App. */
const pipeline = (app: string, title = "Write to candidates") => `
title: ${title}
app: ${app}
steps:
  - id: read
    type: data.read
    with: { type: candidate }
  - id: write
    type: test.send
    forEach: "{{read.items}}"
    with: { to: "{{item.email}}", body: "Hello {{item.name}}" }
`;

/** Submits to each candidate's site: a host from data. */
const submitting = (app: string) => `
title: Apply on sites
app: ${app}
steps:
  - id: read
    type: data.read
    with: { type: candidate }
  - id: apply
    type: test.submit
    forEach: "{{read.items}}"
    with: { url: "{{item.site}}", letter: "Hello" }
`;

// M59-T5: a target from an App's data is new at the gate until approved once in Storm, ticked; then known to the App
describe("targets from an App's data", () => {
  let db: PrismaConnection;
  let userId: string;
  let send: Counting;
  let submit: Counting;
  let reached: string[][];
  let runner: PipelineRunner;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(() => {
    send = new Counting("test.send", () => ({ messageId: "m-1" }));
    reached = [];
    submit = new Counting("test.submit", () => ({ confirmation: "c-1" }));
    // What the step is given to reach, besides the payload.
    const execute = submit.execute.bind(submit);
    submit.execute = (input: Record<string, unknown>, context?: StepContext) => {
      reached.push([...(context?.allowedDomains ?? [])]);
      return execute(input);
    };
    runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([new ReadStep(db.client), send, submit]));
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  /** An App with these candidates, and the pipeline's version in it. */
  async function hiring(title: string, emails: string[], source = pipeline) {
    const app = await appWithTypes(db.client, userId, appSource(title));
    const { appId } = await db.client.app.findFirstOrThrow({ where: { userId, acronym: app.acronym } });
    await saveItems(
      db.client,
      appId,
      "candidate",
      emails.map((email, i) => ({ key: email, value: { email, name: `Candidate ${i + 1}`, site: `https://site${i + 1}.example.com/apply` } })),
    );
    const versionId = await createVersion(db.client, userId, source(app.acronym!), undefined, { app });
    return { appId, versionId, app };
  }

  /** The run's proposals, in order. */
  const proposalsOf = (runId: string) => db.client.proposal.findMany({ where: { runId }, orderBy: { itemIndex: "asc" } });

  /** Approved as the api does, ticking these new targets. */
  async function approve(proposalId: string, ticked: string[] = []) {
    const proposal = await db.client.proposal.findUniqueOrThrow({ where: { proposalId } });
    await db.client.proposal.update({
      where: { proposalId },
      data: { status: "APPROVED", finalPayload: proposal.originalPayload as object, payloadHash: payloadHash(proposal.originalPayload), approvedNewTargets: ticked },
    });
  }

  it("is new until approved once, ticked; then known to the App, and approved again later", async () => {
    const { appId, versionId } = await hiring("Hiring", ["ana@client.example"]);
    const first = await runner.start(versionId, { trigger: "manual" });
    expect(await runner.advance(first)).toBe("WAITING_FOR_USER");
    const [asked] = await proposalsOf(first);
    expect(asked.targets).toEqual([{ field: "to", kind: "recipient", value: "ana@client.example", basis: null, isNew: true, from: "candidate" }]);

    await approve(asked.proposalId, ["ana@client.example"]);
    expect(await runner.advance(first)).toBe("DONE");
    expect(send.calls).toEqual([{ to: "ana@client.example", body: "Hello Candidate 1" }]);
    const [kept] = await approvedTargets.list(db.client, { userId }, appId);
    expect(kept).toMatchObject({ kind: "recipient", value: "ana@client.example", proposalId: asked.proposalId });

    // Known now: no tick asked; approved again, it is kept as last approved now.
    const second = await runner.start(versionId, { trigger: "manual" });
    expect(await runner.advance(second)).toBe("WAITING_FOR_USER");
    const [again] = await proposalsOf(second);
    expect(again.targets).toEqual([
      { field: "to", kind: "recipient", value: "ana@client.example", basis: "known", isNew: false, from: "candidate", knownSince: kept.firstApprovedAt.toISOString() },
    ]);
    await approve(again.proposalId);
    expect(await runner.advance(second)).toBe("DONE");
    expect(send.calls).toHaveLength(2);
    const [later] = await approvedTargets.list(db.client, { userId }, appId);
    expect([later.proposalId, later.firstApprovedAt, later.lastApprovedAt > kept.lastApprovedAt]).toEqual([asked.proposalId, kept.firstApprovedAt, true]);

    // Forgotten, it is new again.
    expect(await approvedTargets.forget(db.client, { userId }, appId, later.approvedTargetId)).toBe(true);
    const third = await runner.start(versionId, { trigger: "manual" });
    expect(await runner.advance(third)).toBe("WAITING_FOR_USER");
    expect(((await proposalsOf(third))[0].targets as unknown as TargetView[])[0]).toMatchObject({ basis: null, isNew: true });
  });

  it("not ticked, the step refuses it and sends nothing; a step that fails keeps nothing", async () => {
    const { appId, versionId } = await hiring("Hiring", ["ana@client.example"]);
    const runId = await runner.start(versionId, { trigger: "manual" });
    await runner.advance(runId);
    await approve((await proposalsOf(runId))[0].proposalId);
    expect(await runner.advance(runId)).toBe("FAILED");
    const step = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "write" } });
    expect(step.error).toBe('Policy refused recipient "ana@client.example" (to)');
    expect(send.calls).toEqual([]);

    // Ticked, but the send failed: nothing was sent to it, so nothing is kept.
    send.failuresLeft = 1;
    const failing = await runner.start(versionId, { trigger: "manual" });
    await runner.advance(failing);
    await approve((await proposalsOf(failing))[0].proposalId, ["ana@client.example"]);
    expect(await runner.advance(failing)).toBe("FAILED");
    expect(await approvedTargets.list(db.client, { userId }, appId)).toEqual([]);
  });

  it("is known only to its App, never auto-approved, and a dry run keeps nothing", async () => {
    const hiringApp = await hiring("Hiring", ["ana@client.example"]);
    const run = await runner.start(hiringApp.versionId, { trigger: "manual" });
    await runner.advance(run);
    await approve((await proposalsOf(run))[0].proposalId, ["ana@client.example"]);
    expect(await runner.advance(run)).toBe("DONE");

    // Another App with the same address: new there.
    const other = await hiring("Clients", ["ana@client.example"], (app) => pipeline(app, "Write to clients"));
    const elsewhere = await runner.start(other.versionId, { trigger: "manual" });
    await runner.advance(elsewhere);
    expect(((await proposalsOf(elsewhere))[0].targets as unknown as TargetView[])[0]).toMatchObject({ basis: null, isNew: true, from: "candidate" });

    // Auto-approve on: a known target from data still waits (only what the pipeline writes acts at once).
    const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: hiringApp.versionId } });
    await db.client.pipeline.update({ where: { pipelineId }, data: { autoApproveVersionId: hiringApp.versionId } });
    const auto = await runner.start(hiringApp.versionId, { trigger: "manual" });
    expect(await runner.advance(auto)).toBe("WAITING_FOR_USER");
    expect((await proposalsOf(auto))[0].status).toBe("PENDING_REVIEW");

    const dry = await hiring("Hiring dry", ["bo@client.example"]);
    const preview = await runner.start(dry.versionId, { trigger: "dry-run", dryRun: true });
    expect(await runner.advance(preview)).toBe("DONE");
    expect(((await proposalsOf(preview))[0].targets as unknown as TargetView[])[0]).toMatchObject({ value: "bo@client.example", isNew: true, from: "candidate" });
    expect(await approvedTargets.list(db.client, { userId }, dry.appId)).toEqual([]);
  });

  it("keeps only targets from data: a new address an edit puts in a written one's place isn't remembered", async () => {
    const { appId, app } = await hiring("Hiring", []);
    const written = await createVersion(
      db.client,
      userId,
      `title: Thank Ana\napp: ${app.acronym}\nsteps:\n  - id: write\n    type: test.send\n    with: { to: ana@acme.test, body: Thanks }\n`,
      undefined,
      { app },
    );
    const runId = await runner.start(written, { trigger: "manual" });
    await runner.advance(runId);
    const [proposal] = await proposalsOf(runId);
    const edited = { to: "zed@acme.test", body: "Thanks" };
    await db.client.proposal.update({
      where: { proposalId: proposal.proposalId },
      data: { status: "APPROVED", finalPayload: edited, payloadHash: payloadHash(edited), approvedNewTargets: ["zed@acme.test"] },
    });
    expect(await runner.advance(runId)).toBe("DONE");
    expect(send.calls).toEqual([edited]);
    expect(await approvedTargets.list(db.client, { userId }, appId)).toEqual([]);
  });

  it("a host from data: kept as the host, known later, and reached as one ticked is", async () => {
    const { appId, versionId } = await hiring("Sites", ["ana@client.example"], submitting);
    const first = await runner.start(versionId, { trigger: "manual" });
    await runner.advance(first);
    const [asked] = await proposalsOf(first);
    expect(asked.targets).toEqual([{ field: "url", kind: "domain", value: "site1.example.com", basis: null, isNew: true, from: "candidate" }]);
    await approve(asked.proposalId, ["site1.example.com"]);
    expect(await runner.advance(first)).toBe("DONE");
    expect(await approvedTargets.list(db.client, { userId }, appId)).toEqual([expect.objectContaining({ kind: "domain", value: "site1.example.com" })]);

    const second = await runner.start(versionId, { trigger: "manual" });
    await runner.advance(second);
    await approve((await proposalsOf(second))[0].proposalId);
    expect(await runner.advance(second)).toBe("DONE");
    // The step was given the known host as one it may reach.
    expect(reached).toEqual([["site1.example.com"], ["site1.example.com"]]);
  });
});
