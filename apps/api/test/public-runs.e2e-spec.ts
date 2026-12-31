import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AccessGrantRequest, type AccessTokenMadeView, type AppDetailView, type PipelineDetailView, type PublicRunView, type RunSummaryView } from "@realentity/storm-shared";
import { authenticator } from "otplib";
import request from "supertest";
import { ACCESS_LIMITS } from "../src/auth/token-gate.service";
import { forgetCode } from "./support/access";
import { createTestApp, type TestApp } from "./support/test-app";

const APP = `
title: Api runs
acronym: api_runs
types:
  note:
    mine: true
    key: text
    fields:
      text: { type: text, required: true }
`;

const OTHER = `
title: Api runs other
acronym: api_runs_other
types:
  thing:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
`;

const pipeline = (acronym: string, extra = "") => `
title: ${acronym}
acronym: ${acronym}
${extra}
steps:
  - id: read
    type: data.read
    with: { type: note }
`;

const LIMITS = { failuresPerAddress: 100_000, failureWindowMs: 60_000, blockMs: 60_000, callsPerTokenPerMinute: 100_000, logDays: 30 };

// M81-T3: runs started with an access token (M81-I2, the api's half)
describe("runs through the public API", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let appId: string;
  let otherId: string;
  let noteType: string;
  let manual: PipelineDetailView;
  let scheduled: PipelineDetailView;
  let otherPipeline: PipelineDetailView;

  const make = async (name: string, grants: Partial<AccessGrantRequest>[]) => {
    forgetCode(api);
    return ((await agent.post("/api/access-tokens").send({ name, code: authenticator.generate(api.totpSecret), grants }).expect(201)).body as AccessTokenMadeView).token;
  };
  const start = (token: string, path: string, body: object = {}) => request(api.http).post(`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body);
  const read = (token: string, runId: string) => request(api.http).get(`/api/v1/runs/${runId}`).set("Authorization", `Bearer ${token}`);
  const save = async (source: string, app: string) => (await agent.post("/api/pipelines").send({ source, bindings: { app } }).expect(201)).body as PipelineDetailView;

  beforeAll(async () => {
    api = await createTestApp({ overrides: [{ provide: ACCESS_LIMITS, useValue: LIMITS }] });
    agent = await api.signedIn();
    db = createPrismaConnection();
    await db.client.accessToken.deleteMany();
    appId = ((await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView).appId;
    otherId = ((await agent.post("/api/apps").send({ source: OTHER }).expect(201)).body as AppDetailView).appId;
    noteType = (await db.client.appType.findFirstOrThrow({ where: { appId, acronym: "note" } })).typeId;
    manual = await save(pipeline("api_manual"), appId);
    scheduled = await save(pipeline("api_scheduled", 'trigger: { schedule: "0 8 * * *" }'), appId);
    otherPipeline = await save(pipeline("api_elsewhere").replace("type: note", "type: thing"), otherId);
  });

  afterAll(async () => {
    await agent.put("/api/kill-switch").send({ engaged: false });
    await db.client.accessToken.deleteMany();
    // What the tests made, gone: other specs list the Apps and pipelines there are.
    const apps = [appId, otherId];
    await db.client.run.deleteMany({ where: { pipelineVersion: { pipeline: { appId: { in: apps } } } } });
    await db.client.pipeline.deleteMany({ where: { appId: { in: apps } } });
    await db.client.app.deleteMany({ where: { appId: { in: apps } } });
    await db.close();
    await api.close();
  });

  it("starts a pipeline as Run does, by id or acronym, whatever its trigger, and History names the token", async () => {
    const token = await make("runner", [{ appId, typeId: null, run: true }]);
    const byAcronym = (await start(token, "/apps/api_runs/pipelines/api_manual/runs").expect(202)).body as PublicRunView;
    expect(byAcronym).toEqual(expect.objectContaining({ pipelineId: manual.pipelineId, status: "QUEUED", waitingForApproval: false }));
    const byId = (await start(token, `/apps/${appId}/pipelines/${scheduled.pipelineId}/runs`).expect(202)).body as PublicRunView;
    expect(byId.pipelineId).toBe(scheduled.pipelineId);
    // No dry run (it would fill the trigger with a past event), and nothing else to send.
    await start(token, "/apps/api_runs/pipelines/api_manual/runs", { dryRun: true }).expect(400);
    // Never its steps' outputs: they may hold what the token can't read.
    expect(Object.keys(byAcronym).sort()).toEqual(["finishedAt", "pipeline", "pipelineId", "runId", "startedAt", "status", "step", "summary", "waitingForApproval"]);

    const history = (await agent.get(`/api/runs?pipelineId=${manual.pipelineId}`).expect(200)).body as RunSummaryView[];
    const shown = history.find((run) => run.runId === byAcronym.runId);
    expect(shown).toEqual(expect.objectContaining({ trigger: "api", startedByToken: "runner" }));

    expect(((await read(token, byAcronym.runId).expect(200)).body as PublicRunView).runId).toBe(byAcronym.runId);
    await start(token, "/apps/api_runs/pipelines/api_manual/runs", { input: { x: 1 } }).expect(400);
  });

  it("refuses without the run right, another App's pipeline, and a run it didn't start", async () => {
    const reader = await make("no-run", [{ appId, typeId: noteType, read: true }]);
    await start(reader, "/apps/api_runs/pipelines/api_manual/runs").expect(404);

    const runner = await make("runner-2", [{ appId, typeId: null, run: true }]);
    await start(runner, `/apps/${appId}/pipelines/${otherPipeline.pipelineId}/runs`).expect(404);
    await start(runner, "/apps/api_runs_other/pipelines/api_elsewhere/runs").expect(404);
    await start(runner, "/apps/api_runs/pipelines/nothing_here/runs").expect(404);

    const other = await make("runner-3", [{ appId, typeId: null, run: true }]);
    const run = (await start(other, "/apps/api_runs/pipelines/api_manual/runs").expect(202)).body as PublicRunView;
    await read(runner, run.runId).expect(404);
    await read(reader, run.runId).expect(404);
    // A run started on the page isn't any token's.
    const own = (await agent.post(`/api/pipelines/${manual.pipelineId}/runs`).send({ dryRun: false }).expect(202)).body as RunSummaryView;
    await read(other, own.runId).expect(404);
    await read(other, "not-a-run").expect(404);
  });

  it("is refused while Storm is paused, as Run is", async () => {
    const token = await make("paused", [{ appId, typeId: null, run: true }]);
    await agent.put("/api/kill-switch").send({ engaged: true }).expect(200);
    const refused = await start(token, "/apps/api_runs/pipelines/api_manual/runs");
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).not.toBe(404);
    await agent.put("/api/kill-switch").send({ engaged: false }).expect(200);
    await start(token, "/apps/api_runs/pipelines/api_manual/runs").expect(202);
  });

  it("keeps a run's token name after the token is deleted", async () => {
    const token = await make("short-lived", [{ appId, typeId: null, run: true }]);
    const run = (await start(token, "/apps/api_runs/pipelines/api_manual/runs").expect(202)).body as PublicRunView;
    await db.client.accessToken.deleteMany({ where: { name: "short-lived" } });
    const kept = await db.client.run.findUniqueOrThrow({ where: { runId: run.runId }, select: { accessTokenId: true, startedByToken: true } });
    expect(kept).toEqual({ accessTokenId: null, startedByToken: "short-lived" });
  });
});
