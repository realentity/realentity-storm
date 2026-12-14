import { KeyRing, seal } from "@realentity/storm-crypto";
import { createPrismaConnection, outsideRequests, type NewOutsideRequest, type PrismaConnection } from "@realentity/storm-db";
import { type OutsideRequestView, type OutsideSystemView, type PipelineDetailView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";

const DAY_MS = 24 * 60 * 60 * 1000;

// M75-T4: Settings → Outside systems, from the outside requests' log
describe("outside systems", () => {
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
    await db.client.outsideRequest.deleteMany();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.credential.deleteMany();
    await db.client.user.deleteMany({ where: { email: { startsWith: "other-" } } });
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const pipeline = async (title: string) =>
    (await agent.post("/api/pipelines").send({ source: `title: ${title}\nsteps:\n  - id: shape\n    type: data.map\n    with: { from: [], expression: "$" }\n`, newApp: true }).expect(201))
      .body as PipelineDetailView;
  const credential = async (name: string) => {
    const credentialId = randomUUID();
    const keys = KeyRing.fromEnv(process.env);
    await db.client.credential.create({ data: { credentialId, userId, name, kind: "API_KEY", allowedHosts: ["api.example.com"], ...seal(keys, credentialId, "made-up-secret") } });
    return credentialId;
  };
  const log = async (entry: Partial<NewOutsideRequest> & { daysAgo?: number }, owner = userId) => {
    await outsideRequests.add(db.client, { userId: owner }, {
      stepType: "http.fetch",
      dryRun: false,
      connection: "https://api.example.com",
      method: "GET",
      path: "/v1/bills",
      durationMs: 40,
      using: [],
      ...entry,
    });
    if (entry.daysAgo !== undefined) {
      const latest = await db.client.outsideRequest.findFirstOrThrow({ orderBy: { at: "desc" } });
      await db.client.outsideRequest.update({ where: { requestId: latest.requestId }, data: { at: new Date(Date.now() - entry.daysAgo * DAY_MS) } });
    }
  };
  const systems = async () => (await agent.get("/api/outside-systems").expect(200)).body as OutsideSystemView[];

  it("lists each system: who reaches it and with what, when it last worked, its last failure and this week's failures", async () => {
    const bills = await pipeline("Bill reader");
    const other = await pipeline("Other reader");
    const key = await credential("billing-key");
    const gone = randomUUID();
    const run = await db.client.run.create({ data: { userId, pipelineVersionId: bills.current!.pipelineVersionId, trigger: "manual", status: "FAILED" } });
    const by = { appId: bills.app.appId, pipelineId: bills.pipelineId };
    await log({ ...by, using: [`credential:${key}`], status: 200, daysAgo: 10 });
    await log({ ...by, using: [`credential:${key}`], status: 401, failureKind: "auth", runId: run.runId, stepKey: "fetch", daysAgo: 8 });
    await log({ ...by, using: [`credential:${gone}`], status: 500, failureKind: "answer", runId: run.runId, stepKey: "fetch", daysAgo: 2 });
    await log({ appId: other.app.appId, pipelineId: other.pipelineId, status: 200, daysAgo: 1 });
    await log({ connection: "postgres://db.example.com:5432/app", method: "QUERY", path: "", failureKind: "connection", ...by, daysAgo: 3 });
    // Another user's: never listed.
    const stranger = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    await log({ connection: "https://theirs.example.com" }, stranger.userId);

    const listed = await systems();
    expect(listed.map((s) => s.connection)).toEqual(["https://api.example.com", "postgres://db.example.com:5432/app"]);
    const [api_, database] = listed;
    expect(api_).toMatchObject({
      kind: "api",
      requests: 4,
      failures7d: 1,
      lastFailure: { kind: "answer", status: 500, runId: run.runId, stepKey: "fetch" },
    });
    expect(Date.now() - new Date(api_.lastWorkedAt!).getTime()).toBeGreaterThan(0.9 * DAY_MS);
    expect(Date.now() - new Date(api_.lastWorkedAt!).getTime()).toBeLessThan(1.1 * DAY_MS);
    expect(api_.apps.map((a) => a.id).sort()).toEqual([bills.app.appId, other.app.appId].sort());
    expect(api_.pipelines.map((p) => p.title).sort()).toEqual(["Bill reader", "Other reader"]);
    // The credentials under their names now; one removed since says so.
    expect(api_.using).toEqual(expect.arrayContaining([{ ref: `credential:${key}`, name: "billing-key" }, { ref: `credential:${gone}`, name: null }]));
    expect(api_.using).toHaveLength(2);
    expect(database).toMatchObject({ kind: "database", requests: 1, failures7d: 1, lastWorkedAt: null, lastFailure: { kind: "connection" } });

    // A rename shows; a deleted pipeline leaves its requests, unlinked.
    await db.client.credential.update({ where: { credentialId: key }, data: { name: "bills-key" } });
    await agent.delete(`/api/pipelines/${other.pipelineId}`).expect(204);
    const again = (await systems())[0];
    expect(again.using).toEqual(expect.arrayContaining([{ ref: `credential:${key}`, name: "bills-key" }]));
    expect(again.pipelines.map((p) => p.title)).toEqual(["Bill reader"]);
    expect(again.requests).toBe(4);
  });

  it("a system's latest requests, newest first; only the user's", async () => {
    const bills = await pipeline("Bill reader");
    await log({ pipelineId: bills.pipelineId, status: 200, daysAgo: 2 });
    await log({ pipelineId: bills.pipelineId, status: 401, failureKind: "auth", stepKey: "fetch", daysAgo: 1 });
    await log({ connection: "https://other.example.com" });
    const stranger = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    await log({ status: 503 }, stranger.userId);

    const requests = (await agent.get(`/api/outside-systems/requests?connection=${encodeURIComponent("https://api.example.com")}`).expect(200))
      .body as OutsideRequestView[];
    expect(requests.map((r) => [r.status, r.failureKind, r.pipeline?.title ?? null])).toEqual([
      [401, "auth", "Bill reader"],
      [200, null, "Bill reader"],
    ]);
    expect(requests[0]).toMatchObject({ method: "GET", path: "/v1/bills", stepKey: "fetch", stepType: "http.fetch", dryRun: false, durationMs: 40 });
    await agent.get("/api/outside-systems/requests").expect(400);
    expect(await systems()).toHaveLength(2);
  });

  it("names a pipeline only tried so far (a draft), never one of another user's", async () => {
    const tried = (await agent.post("/api/pipelines/dry-run").send({ source: "title: Tried reader\nsteps:\n  - id: shape\n    type: data.map\n    with: { from: [], expression: \"$\" }\n", newApp: true }).expect(202))
      .body as { pipeline: PipelineDetailView };
    expect(tried.pipeline.currentVersion).toBeNull();
    const stranger = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    const theirApp = await db.client.app.create({ data: { userId: stranger.userId, name: "Theirs", acronym: "theirs" } });
    const theirs = await db.client.pipeline.create({ data: { userId: stranger.userId, name: "Theirs", acronym: "theirs", appId: theirApp.appId } });
    await log({ pipelineId: tried.pipeline.pipelineId, dryRun: true });
    await log({ pipelineId: theirs.pipelineId });
    const [system] = await systems();
    expect(system.pipelines).toEqual([{ id: tried.pipeline.pipelineId, title: "Tried reader" }]);
    const requests = (await agent.get(`/api/outside-systems/requests?connection=${encodeURIComponent("https://api.example.com")}`).expect(200))
      .body as OutsideRequestView[];
    expect(requests.map((r) => r.pipeline?.title ?? null).sort()).toEqual(["Tried reader", null].sort());
  });

  it("is empty without requests", async () => {
    expect(await systems()).toEqual([]);
  });
});
