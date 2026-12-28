import { createPrismaConnection, database, type PrismaConnection } from "@realentity/storm-db";
import { JobQueue } from "@realentity/storm-queue";
import { type HealthView, type SelfCheckRequestView } from "@realentity/storm-shared";
import request from "supertest";
import { HealthChecks } from "../src/health/health-checks";
import { createTestApp, type TestApp } from "./support/test-app";

const TOKEN = "h".repeat(40);
const HOUR = 3_600_000;

// M26-I1
describe("watching the server: health reports", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let alerts: string[];

  beforeAll(async () => {
    process.env.HEALTH_REPORT_TOKEN = TOKEN;
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
    api.app.get(HealthChecks).alert = (text) => (alerts.push(text), Promise.resolve());
  });

  beforeEach(() => {
    alerts = [];
  });

  afterEach(async () => {
    await db.client.healthCheck.deleteMany();
  });

  afterAll(async () => {
    delete process.env.HEALTH_REPORT_TOKEN;
    await db.close();
    await api.close();
  });

  const report = (body: Record<string, unknown>, token: string | null = TOKEN) => {
    const call = request(api.http).post("/api/hooks/health");
    return (token === null ? call : call.set("x-storm-health-token", token)).send(body);
  };
  const evaluate = (hoursLater: number) => api.app.get(HealthChecks).evaluate(new Date(Date.now() + hoursLater * HOUR));

  it("a failed backup, a stopped one and a full disk each alert once; recovery is told once", async () => {
    await report({ name: "backup", ok: true, detail: "Backup finished OK", maxAgeHours: 26 }).expect(204);
    await report({ name: "server", ok: true, detail: "/ 41%, /data 63%; no failed services", maxAgeHours: 5 }).expect(204);
    expect(alerts).toEqual([]);

    // A full disk: told once, however often it is reported.
    await report({ name: "server", ok: false, detail: "/data is 91% full; ", maxAgeHours: 5 }).expect(204);
    await report({ name: "server", ok: false, detail: "/data is 92% full; ", maxAgeHours: 5 }).expect(204);
    expect(alerts).toEqual(["⚠️ Storm: server: /data is 91% full; "]);
    await report({ name: "server", ok: true, detail: "/ 41%, /data 70%; no failed services", maxAgeHours: 5 }).expect(204);
    expect(alerts.at(-1)).toBe("✅ Storm: server is fine again: / 41%, /data 70%; no failed services");

    // A backup that failed, then one that didn't run at all.
    await report({ name: "backup", ok: false, detail: "Backup failed (exit 1): journalctl -u nightly-backup" }).expect(204);
    expect(alerts.at(-1)).toBe("⚠️ Storm: backup: Backup failed (exit 1): journalctl -u nightly-backup");
    await report({ name: "backup", ok: true, detail: "Backup finished OK" }).expect(204);
    alerts = [];
    await evaluate(27);
    await evaluate(28);
    expect(alerts).toEqual([
      expect.stringMatching(/^⚠️ Storm: backup: no report since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(expected every 26 h\)$/),
      expect.stringMatching(/^⚠️ Storm: server: no report since .* \(expected every 5 h\)$/),
    ]);

    const view = (await agent.get("/api/health/checks").expect(200)).body as HealthView;
    expect(view.checks.map((c) => [c.name, c.ok, c.problem])).toEqual([
      ["backup", true, false],
      ["server", true, false],
    ]);
    expect(view.worker.state).toBeDefined();
  });

  it("refuses a wrong or missing token like an unknown path, and a report that isn't one", async () => {
    await report({ name: "backup", ok: true }, "x".repeat(40)).expect(404);
    await report({ name: "backup", ok: true }, null).expect(404);
    await report({ name: "Backup!", ok: true }).expect(400);
    await report({ name: "backup", ok: "yes" }).expect(400);
    expect(await db.client.healthCheck.count()).toBe(0);
    await request(api.http).get("/api/health/checks").expect(401);
  });

  // M79-T1: the worker's self-check writes its rows beside the server's reports.
  it("the self-check's rows: shown apart, a ❌ told once in one message, a ⚠️ and a recovery not told", async () => {
    const self = (name: string, ok: boolean, detail: string, more: { warning?: boolean; advice?: string; hoursAgo?: number } = {}) =>
      db.client.healthCheck.upsert({
        where: { name },
        create: { name, source: "SELF", ok, warning: more.warning ?? false, detail, advice: more.advice ?? "", reportedAt: new Date(Date.now() - (more.hoursAgo ?? 0) * HOUR), maxAgeHours: 13 },
        update: { ok, warning: more.warning ?? false, detail, advice: more.advice ?? "", reportedAt: new Date(Date.now() - (more.hoursAgo ?? 0) * HOUR) },
      });
    await report({ name: "backup", ok: true, detail: "Backup finished OK" }).expect(204);
    await self("Queue", true, "Jobs failed in the last 24 hours: learning 1", { warning: true, advice: "History shows the runs" });
    await self("Secrets", false, "1 don't open with this key: site", { advice: "Put back the key" });
    await self("Data folders", false, "Can't write to run files (/data/artifacts)", { advice: "uid 1000" });
    await evaluate(0);
    await evaluate(0);
    expect(alerts).toEqual([
      "❌ Storm's self-check:\n• Data folders: Can't write to run files (/data/artifacts). uid 1000\n• Secrets: 1 don't open with this key: site. Put back the key",
    ]);

    const view = (await agent.get("/api/health/checks").expect(200)).body as HealthView;
    expect(view.checks.map((c) => c.name)).toEqual(["backup"]);
    expect(view.self.map((c) => [c.name, c.ok, c.warning, c.problem, c.advice])).toEqual([
      ["Data folders", false, false, true, "uid 1000"],
      ["Queue", true, true, false, "History shows the runs"],
      ["Secrets", false, false, true, "Put back the key"],
    ]);

    // Fine again: shown, not told.
    alerts = [];
    await self("Secrets", true, "All open with this key: site");
    await evaluate(0);
    expect(alerts).toEqual([]);

    // The self-check stopped: its rows go stale, told in one message (Data folders was told already, and still is one).
    await self("Secrets", true, "All open with this key: site", { hoursAgo: 14 });
    await self("Queue", true, "No job failed in the last 24 hours; none waiting", { hoursAgo: 14 });
    await self("Data folders", true, "run files, documents: writable", { hoursAgo: 14 });
    await evaluate(0);
    expect(alerts).toEqual([expect.stringMatching(/^❌ Storm's self-check:\n• Queue: not checked since .* UTC\n• Secrets: not checked since .* UTC$/)]);
  });

  // M79-T4: the two kinds of rows told side by side, each as it should be.
  it("in one evaluation, a server's report is told as before and the self-check's failures in a message of their own", async () => {
    const self = (name: string, ok: boolean, detail: string, warning = false) =>
      db.client.healthCheck.create({ data: { name, source: "SELF", ok, warning, detail, advice: "", reportedAt: new Date(), maxAgeHours: 13 } });
    await report({ name: "backup", ok: true, detail: "Backup finished OK" }).expect(204);
    await self("Email: me@storm.test", false, "IMAP: Invalid credentials");
    await self("Queue", true, "Jobs failed in the last 24 hours: learning 1", true);
    alerts = [];
    await report({ name: "backup", ok: false, detail: "Backup failed (exit 1)" }).expect(204);
    expect(alerts).toEqual(["⚠️ Storm: backup: Backup failed (exit 1)", "❌ Storm's self-check:\n• Email: me@storm.test: IMAP: Invalid credentials"]);

    // The server's recovery is told; the self-check's isn't.
    alerts = [];
    await db.client.healthCheck.update({ where: { name: "Email: me@storm.test" }, data: { ok: true, detail: "It signs in to IMAP and to SMTP" } });
    await report({ name: "backup", ok: true, detail: "Backup finished OK" }).expect(204);
    expect(alerts).toEqual(["✅ Storm: backup is fine again: Backup finished OK"]);
  });

  // M79-T3: the Health page's Check now.
  it("Check now asks the worker for a self-check, for the signed-in user only", async () => {
    const asked = jest.spyOn(JobQueue.prototype, "requestSelfCheck").mockResolvedValue();
    await request(api.http).post("/api/health/self-check").expect(401);
    expect(asked).not.toHaveBeenCalled();
    const before = Date.now();
    const { requestedAt } = (await agent.post("/api/health/self-check").expect(202)).body as SelfCheckRequestView;
    expect(asked).toHaveBeenCalledTimes(1);
    expect(new Date(requestedAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
    asked.mockRestore();
  });

  it("the container's health check asks the database (M74-T9d: database.ping), and says when it doesn't answer", async () => {
    const ping = jest.spyOn(database, "ping");
    await request(api.http).get("/api/health").expect(200);
    expect(ping).toHaveBeenCalledTimes(1);
    ping.mockRejectedValueOnce(new Error("the database is down"));
    await request(api.http).get("/api/health").expect(503);
    ping.mockRestore();
  });
});
