import { exampleYaml } from "@realentity/storm-shared/example-files";
import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle, readAppSource } from "@realentity/storm-shared";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { type AddressInfo, BlockList, createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { join } from "node:path";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { HttpCheckStep, NetCheckStep, type CheckOptions } from "../src/steps/check-steps";
import { FilterStep, SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { HistoryStep } from "../src/steps/history-step";
import { AlertStep, MapStep } from "../src/steps/map-alert-steps";
import { Counting, createVersion } from "./support/test-steps";
import { itemKey, keepTypes, readItem, readItems, saveRow, updateRow } from "./support/type-ids";

jest.setTimeout(60_000);

const SERVER_OPS = exampleYaml("apps/server-ops.yaml");
const CHECK_MONITORS = exampleYaml("check_monitors.yaml");

/**
 * The test's addresses: its servers listen on 127.0.0.1, which here plays a LAN address (private: only from a field of
 * mine); link-local and metadata stay never. nas.home.example resolves to it.
 */
function testOptions(): CheckOptions {
  const never = new BlockList();
  never.addSubnet("169.254.0.0", 16, "ipv4");
  never.addSubnet("0.0.0.0", 8, "ipv4");
  const lan = new BlockList();
  lan.addSubnet("127.0.0.0", 8, "ipv4");
  lan.addSubnet("192.168.0.0", 16, "ipv4");
  const resolve = (host: string) =>
    host === "nas.home.example" ? Promise.resolve([{ address: "127.0.0.1", family: 4 }]) : Promise.reject(new Error(`ENOTFOUND ${host}`));
  return { never, private: lan, resolve, ping: () => Promise.resolve(3) };
}

// M47-I1, S1 (the worker's half): your Monitors checked; one down opens an Incident, up again resolves it
describe("checks and monitors", () => {
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  let web: Server;
  let webPort: number;
  let healthy = true;
  let tcp: TcpServer;
  let tcpPort: number;
  let closedPort: number;
  let telegram: Counting;
  let runner: PipelineRunner;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    web = createServer((req, res) => {
      if (req.url === "/moved") return res.writeHead(302, { location: "/health" }).end();
      if (req.url === "/ping") {
        const page = healthy ? { status: "ok", reply: "pong", queue: { depth: 12 }, state: "HEALTHY" } : { status: "degraded", queue: { depth: 500 }, state: "Sick" };
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(page));
      }
      // The text past the first 64 KB: never looked for.
      if (req.url === "/big") return res.writeHead(200).end(`${"x".repeat(70 * 1024)}pong`);
      // Headers, then a page that never ends.
      if (req.url === "/slow") return void res.writeHead(200).write("still");
      res.writeHead(healthy ? 200 : 503).end("a page read only for match");
    });
    await new Promise<void>((done) => web.listen(0, "127.0.0.1", done));
    webPort = (web.address() as AddressInfo).port;
    tcp = createTcpServer((socket) => socket.end());
    await new Promise<void>((done) => tcp.listen(0, "127.0.0.1", done));
    tcpPort = (tcp.address() as AddressInfo).port;
    // A port nothing listens on: one opened and closed.
    const probe = createTcpServer();
    await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
    closedPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((done) => probe.close(() => done()));
  });

  beforeEach(async () => {
    healthy = true;
    const app = await db.client.app.create({ data: { userId, name: "Server ops", acronym: acronymFromTitle("Server ops")! } });
    const version = await db.client.appVersion.create({ data: { appId: app.appId, version: 1, definition: {}, source: SERVER_OPS } });
    await db.client.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(db.client, app.appId);
    appId = app.appId;
    telegram = new Counting("notify.telegram", () => ({ sent: true }));
    const options = testOptions();
    runner = new PipelineRunner(
      db.client,
      defaultCatalog(),
      new ExecutorRegistry([
        new ReadStep(db.client),
        new SaveStep(db.client),
        new MapStep(),
        new HistoryStep(db.client),
        new FilterStep(),
        new AlertStep(db.client),
        new HttpCheckStep(options),
        new NetCheckStep(options),
        telegram,
      ]),
    );
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.collection.deleteMany();
  });

  afterAll(async () => {
    await new Promise<void>((done) => web.close(() => done()));
    await new Promise<void>((done) => tcp.close(() => done()));
    await db.close();
  });

  /** A monitor as its page adds one: the name, the rest yours (mine). */
  const monitor = async (name: string, mine: Record<string, unknown>) =>
    saveRow(db.client, appId, "monitor", { key: name, value: { name }, mine: mine });
  const entity = async (type: string, key: string) => {
    const row = await readItem(db.client, appId, type, key);
    return { ...(row.value), stage: row.stage };
  };

  it("examples/apps/server-ops.yaml: status, response times and certificates kept; an incident opened and resolved, told once each", async () => {
    await monitor("nas", { kind: "http", url: `http://nas.home.example:${webPort}/moved` });
    await monitor("db", { kind: "tcp", host: "nas.home.example", port: closedPort });
    await monitor("router", { kind: "ping", host: "192.168.1.1" });
    await monitor("metadata", { kind: "http", url: "http://169.254.169.254/latest/meta-data/" });
    await monitor("old", { kind: "http", url: `http://nas.home.example:${webPort}/`, paused: true });
    const versionId = await createVersion(db.client, userId, CHECK_MONITORS, new PipelineCompiler(defaultCatalog()), { app: readAppSource(SERVER_OPS) });
    const run = async () => {
      const runId = await runner.start(versionId, { trigger: "manual" });
      expect(await runner.advance(runId)).toBe("DONE");
      return runId;
    };

    await run();
    expect(await entity("monitor", "nas")).toMatchObject({ status: "up", ms: expect.any(Number) as unknown });
    expect(await entity("monitor", "nas")).not.toHaveProperty("error");
    expect(await entity("monitor", "db")).toMatchObject({ status: "down", error: `port ${closedPort} refused the connection` });
    expect(await entity("monitor", "router")).toMatchObject({ status: "up", ms: 3 });
    // A metadata address is never checked, even typed by you.
    expect(await entity("monitor", "metadata")).toMatchObject({ status: "down", error: expect.stringContaining("never checked") as unknown });
    expect(await entity("monitor", "old")).toEqual({ name: "old", stage: null });
    const incidents = await readItems(db.client, appId, "incident");
    expect(incidents.map((i) => [(i.value as { subject: string }).subject, i.stage])).toEqual([
      ["db", "open"],
      ["metadata", "open"],
    ]);
    expect(telegram.calls.map((i) => i.text).sort()).toEqual([
      `Down: db. port ${closedPort} refused the connection`,
      "Down: metadata. 169.254.169.254 is a loopback, link-local or metadata address: never checked",
    ]);
    expect(await db.client.dataPoint.count({ where: { userId, collection: { acronym: "monitor_ms" }, key: "nas" } })).toBe(1);

    // Still down: no new incident, nothing told. The port opens: resolved, told once.
    await run();
    expect(await db.client.dataEntity.count({ where: { appId, type: { acronym: "incident" } } })).toBe(2);
    expect(telegram.calls).toHaveLength(2);
    await updateRow(db.client, {
      where: await itemKey(db.client, appId, "monitor", "db"),
      data: { mine: { kind: "tcp", host: "nas.home.example", port: tcpPort } },
    });
    await run();
    expect(await entity("monitor", "db")).toMatchObject({ status: "up" });
    const db1 = incidents.find((i) => (i.value as { subject: string }).subject === "db")!;
    expect(await entity("incident", db1.key)).toMatchObject({ stage: "resolved", minutes: expect.any(Number) as unknown });
    expect(telegram.calls.at(-1)?.text).toMatch(/^Up again: db, after \d+ minutes\.$/);
    expect(await db.client.dataPoint.count({ where: { userId, collection: { acronym: "monitor_ms" }, key: "nas" } })).toBe(3);
  });

  // M47-T5: each monitor's uptime over 7 and 30 days, from its incidents' downtime (one still open until now)
  it("examples/apps/server-ops.yaml: a monitor's uptime over 7 and 30 days from its incidents", async () => {
    await monitor("nas", { kind: "http", url: `http://nas.home.example:${webPort}/moved` });
    await monitor("db", { kind: "tcp", host: "nas.home.example", port: closedPort });
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const DAY = 24 * 60;
    const incident = (key: string, subject: string, started: number, resolved: number | null, source = "monitor") =>
      saveRow(db.client, appId, "incident", {
        key,
        value: { id: key, title: `${subject} is down`, source, subject, started_at: ago(started), ...(resolved === null ? {} : { resolved_at: ago(resolved) }) },
        stage: resolved === null ? "open" : "resolved",
      });
    // nas: 2 hours 3 days ago; a day across the 7 days' edge (8 to 6 days ago: one day in them); a day 20 days ago;
    // one 40 days ago (in neither); another source's of the same name (not a monitor's).
    await incident("n1", "nas", 3 * DAY, 3 * DAY - 120);
    await incident("n2", "nas", 8 * DAY, 6 * DAY);
    await incident("n3", "nas", 20 * DAY, 19 * DAY);
    await incident("n4", "nas", 40 * DAY, 39 * DAY);
    await incident("x1", "nas", 2 * DAY, DAY, "database");
    // db: down for the last hour, still open.
    await incident("d1", "db", 60, null);
    const versionId = await createVersion(db.client, userId, CHECK_MONITORS, new PipelineCompiler(defaultCatalog()), { app: readAppSource(SERVER_OPS) });
    const runId = await runner.start(versionId, { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("DONE");
    // 7 days: (120 + 1,440) of 10,080 minutes down; 30 days: (120 + 2,880 + 1,440) of 43,200.
    expect(await entity("monitor", "nas")).toMatchObject({ status: "up", uptime_7d: 84.52, uptime_30d: 89.72 });
    // 60 of 10,080 and of 43,200 minutes.
    expect(await entity("monitor", "db")).toMatchObject({ status: "down", uptime_7d: 99.4, uptime_30d: 99.86 });
  });

  /** Check monitors saved; each call one run to its end. */
  const checking = async () => {
    const versionId = await createVersion(db.client, userId, CHECK_MONITORS, new PipelineCompiler(defaultCatalog()), { app: readAppSource(SERVER_OPS) });
    return async () => {
      const runId = await runner.start(versionId, { trigger: "manual" });
      expect(await runner.advance(runId)).toBe("DONE");
    };
  };
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const openIncidents = async () =>
    (await readItems(db.client, appId, "incident"))
      .filter((i) => i.stage !== "resolved")
      .map((i) => [(i.value as { subject: string }).subject, (i.value as { detail?: string }).detail])
      .sort((x, y) => String(x[0]).localeCompare(String(y[0])));

  // A push monitor: a job's reports (kept by Monitor alerts) judged here, down when it said so or is late
  it("examples/apps/server-ops.yaml: a push monitor is down when its job reports down or no report comes in time; nothing yet, no status", async () => {
    const push = (name: string, maxAge: number | undefined, report: Record<string, unknown> = {}) =>
      saveRow(db.client, appId, "monitor", { key: name, value: { name, ...report }, mine: { kind: "push", ...(maxAge ? { max_age_hours: maxAge } : {}) } });
    await push("backup", 26, { reported: "up", report_message: "41 MB", reported_at: hoursAgo(1) });
    await push("late", 26, { reported: "up", reported_at: hoursAgo(30) });
    await push("failed", 26, { reported: "down", report_message: "disk full", reported_at: hoursAgo(2) });
    await push("weekly", 174);
    await push("any", undefined, { reported: "up", reported_at: hoursAgo(1000) });
    const run = await checking();

    await run();
    expect(await entity("monitor", "backup")).toMatchObject({ status: "up", uptime_7d: 100 });
    expect(await entity("monitor", "backup")).not.toHaveProperty("error");
    expect(await entity("monitor", "late")).toMatchObject({ status: "down", error: "No report for 30 hours" });
    expect(await entity("monitor", "failed")).toMatchObject({ status: "down", error: "disk full" });
    // Without max_age_hours, only a down report is down.
    expect(await entity("monitor", "any")).toMatchObject({ status: "up" });
    // Nothing reported yet: no status, and when it was first seen.
    const weekly = await entity("monitor", "weekly");
    expect(weekly).not.toHaveProperty("status");
    expect(weekly).toMatchObject({ waiting_since: expect.any(String) as unknown });
    // At once: a push monitor has no tries.
    expect(await openIncidents()).toEqual([
      ["failed", "disk full"],
      ["late", "No report for 30 hours"],
    ]);
    expect(telegram.calls.map((c) => c.text).sort()).toEqual(["Down: failed. disk full", "Down: late. No report for 30 hours"]);

    // Still no report, a week and more after it was first seen: down, and said so. A report up again resolves.
    await updateRow(db.client, { where: await itemKey(db.client, appId, "monitor", "weekly"), data: { value: { ...weekly, stage: undefined, waiting_since: hoursAgo(200) } } });
    await updateRow(db.client, {
      where: await itemKey(db.client, appId, "monitor", "failed"),
      data: { value: { ...(await entity("monitor", "failed")), stage: undefined, reported: "up", report_message: "ok", reported_at: hoursAgo(0) } },
    });
    await run();
    expect(await entity("monitor", "failed")).toMatchObject({ status: "up" });
    expect(await entity("monitor", "failed")).not.toHaveProperty("error");
    expect(await openIncidents()).toEqual([
      ["late", "No report for 30 hours"],
      ["weekly", "No report since it was added, 200 hours ago"],
    ]);
    expect(telegram.calls.slice(2).map((c) => c.text).sort()).toEqual([
      "Down: weekly. No report since it was added, 200 hours ago",
      expect.stringMatching(/^Up again: failed, after \d+ minutes\.$/) as unknown,
    ]);
  });

  // Retries: an incident only after its tries failed checks in a row; down on the list at once
  it("examples/apps/server-ops.yaml: with tries 3, two failed checks open nothing and the third opens one incident", async () => {
    await monitor("nas", { kind: "http", url: `http://nas.home.example:${webPort}/health`, tries: 3 });
    const run = await checking();
    healthy = false;
    await run();
    expect(await entity("monitor", "nas")).toMatchObject({ status: "down", fails: 1 });
    await run();
    expect(await entity("monitor", "nas")).toMatchObject({ status: "down", fails: 2 });
    expect(await openIncidents()).toEqual([]);
    await run();
    expect(await entity("monitor", "nas")).toMatchObject({ status: "down", fails: 3 });
    expect(await openIncidents()).toEqual([["nas", "status 503"]]);
    await run();
    expect(await db.client.dataEntity.count({ where: { appId, type: { acronym: "incident" } } })).toBe(1);
    expect(telegram.calls.map((c) => c.text)).toEqual(["Down: nas. status 503"]);
    healthy = true;
    await run();
    expect(await entity("monitor", "nas")).toMatchObject({ status: "up", fails: 0 });
    expect(await openIncidents()).toEqual([]);
    // A short failure: down on the list, no incident.
    healthy = false;
    await run();
    healthy = true;
    await run();
    expect(await db.client.dataEntity.count({ where: { appId, type: { acronym: "incident" } } })).toBe(1);
  });

  // Must match: an API that answers 200 while its page says it is in trouble is down
  it("examples/apps/server-ops.yaml: a monitor whose page must match is down when it doesn't; a typo only that monitor down; without the field, as before", async () => {
    await monitor("api", { kind: "http", url: `http://nas.home.example:${webPort}/ping`, match: 'status = "ok"' });
    await monitor("typo", { kind: "http", url: `http://nas.home.example:${webPort}/ping`, match: 'status = "ok' });
    await monitor("site", { kind: "http", url: `http://nas.home.example:${webPort}/ping` });
    const run = await checking();
    await run();
    expect(await entity("monitor", "api")).toMatchObject({ status: "up" });
    expect(await entity("monitor", "typo")).toMatchObject({ status: "down", error: expect.stringMatching(/^the match couldn't be evaluated \(JSONata \w+\): status = "ok$/) as unknown });
    healthy = false;
    await run();
    expect(await entity("monitor", "api")).toMatchObject({ status: "down", error: 'the page doesn\'t match status = "ok"' });
    expect(await entity("monitor", "site")).toMatchObject({ status: "up" });
    expect((await openIncidents()).map(([subject]) => subject)).toEqual(["api", "typo"]);
  });

  // A certificate with less than 14 days left: told once, and once renewed; no incident
  it("examples/apps/server-ops.yaml: a certificate about to expire is told once, and once when it is renewed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "storm-tls-"));
    const serve = async (days: number) => {
      const [key, cert] = [join(dir, `key-${days}.pem`), join(dir, `cert-${days}.pem`)];
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", String(days), "-subj", "/CN=nas.home.example", "-keyout", key, "-out", cert], { stdio: "ignore" });
      const server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => res.writeHead(204).end());
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      return server;
    };
    const [soon, renewed] = [await serve(10), await serve(90)];
    const at = (server: ReturnType<typeof createHttpsServer>) => `https://nas.home.example:${(server.address() as AddressInfo).port}/`;
    try {
      await monitor("nas", { kind: "http", url: at(soon), ignore_tls_errors: true });
      const run = await checking();
      await run();
      await run();
      expect(telegram.calls.map((c) => c.text)).toEqual([expect.stringMatching(/^The certificate of nas expires in (9|10) days\.$/) as unknown]);
      expect(await entity("monitor", "nas")).toMatchObject({ status: "up" });
      expect(await entity("monitor", "nas")).not.toHaveProperty("days");
      expect(await openIncidents()).toEqual([]);
      await updateRow(db.client, { where: await itemKey(db.client, appId, "monitor", "nas"), data: { mine: { kind: "http", url: at(renewed), ignore_tls_errors: true } } });
      await run();
      expect(telegram.calls.at(-1)?.text).toMatch(/^The certificate of nas is renewed: (89|90) days left\.$/);
      expect(telegram.calls).toHaveLength(2);
    } finally {
      await Promise.all([soon, renewed].map((s) => new Promise<void>((done) => s.close(() => done()))));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("http.check and net.check", () => {
    const context = (privateHosts: boolean): StepContext => ({
      runId: "00000000-0000-4000-8000-000000000001",
      userId,
      pipelineId: "00000000-0000-4000-8000-000000000002",
      stepId: "s",
      stepKey: "check",
      itemIndex: null,
      dryRun: false,
      recordUsage: () => undefined,
      attention: NO_ATTENTION,
      privateHosts,
    });
    const http = (input: Record<string, unknown>, privateHosts = true) =>
      new HttpCheckStep(testOptions()).execute(defaultCatalog().get("http.check")!.input.parse(input), context(privateHosts)) as Promise<Record<string, unknown>>;

    it("reaches a private address only from a field of mine; never metadata; says why down, never fails", async () => {
      const url = `http://nas.home.example:${webPort}/health`;
      expect(await http({ url })).toMatchObject({ state: "up", status: 200, refused: false, address: "127.0.0.1" });
      expect(await http({ url }, false)).toMatchObject({
        state: "down",
        refused: true,
        error: "nas.home.example is 127.0.0.1, a private address: only an address you typed in a field of mine (a monitor's) may be private",
      });
      expect(await http({ url: "http://metadata.google.internal/computeMetadata/v1/" })).toMatchObject({ state: "down", refused: true });
      healthy = false;
      expect(await http({ url })).toMatchObject({ state: "down", status: 503, error: "status 503" });
      expect(await http({ url, expect: 503 })).toMatchObject({ state: "up", status: 503 });
      expect(await http({ url: "http://unknown.example/" })).toMatchObject({ state: "down", refused: false, error: "ENOTFOUND unknown.example" });
      const net = (input: Record<string, unknown>, privateHosts = true) =>
        new NetCheckStep(testOptions()).execute(defaultCatalog().get("net.check")!.input.parse(input), context(privateHosts)) as Promise<Record<string, unknown>>;
      expect(await net({ host: "nas.home.example", kind: "tcp", port: tcpPort })).toMatchObject({ state: "up" });
      expect(await net({ host: "nas.home.example", kind: "tcp", port: tcpPort }, false)).toMatchObject({ state: "down", refused: true });
      expect(await net({ host: "nas.home.example", kind: "tcp" })).toMatchObject({ state: "down", error: "a tcp check needs a port" });
      expect(await net({ host: "169.254.169.254", kind: "ping" })).toMatchObject({ state: "down", refused: true });
    });

    it("with match: up only when the expression is true over the page's first 64 KB, and says only whether it was", async () => {
      const ping = `http://nas.home.example:${webPort}/ping`;
      const page = `http://nas.home.example:${webPort}/health`;
      expect(await http({ url: ping })).toMatchObject({ state: "up", matched: null });
      // Its JSON: a value, a number under a line, whatever the case; its text.
      for (const match of ['status = "ok"', "queue.depth < 100", '$lowercase(state) = "healthy"', '$contains($text, "pong")']) {
        expect(await http({ url: ping, match })).toMatchObject({ state: "up", status: 200, matched: true, error: null });
      }
      // A page that isn't JSON: $ is undefined, $text is there.
      expect(await http({ url: page, match: '$contains($text, "match")' })).toMatchObject({ state: "up", matched: true });
      expect(await http({ url: page, match: 'status = "ok"' })).toMatchObject({ state: "down", matched: false });
      healthy = false;
      const missing = await http({ url: ping, match: "queue.depth < 100" });
      expect(missing).toMatchObject({ state: "down", up: false, status: 200, matched: false, error: "the page doesn't match queue.depth < 100" });
      // Nothing of the page in the output, nor a value from it in an error.
      expect(JSON.stringify(missing)).not.toMatch(/degraded|500|Sick/);
      const failed = await http({ url: ping, match: "queue.depth + status" });
      expect(failed).toMatchObject({ state: "down", matched: null, error: expect.stringMatching(/^the match couldn't be evaluated \(JSONata \w+\): queue\.depth \+ status$/) as unknown });
      expect(JSON.stringify(failed)).not.toMatch(/degraded|Sick/);
      healthy = true;
      // Past 64 KB, never seen; an empty match doesn't read the page.
      expect(await http({ url: `http://nas.home.example:${webPort}/big`, match: '$contains($text, "pong")' })).toMatchObject({ state: "down", matched: false });
      expect(await http({ url: ping, match: "" })).toMatchObject({ state: "up", matched: null });
      // A page that doesn't end in time: down, said why.
      expect(await http({ url: `http://nas.home.example:${webPort}/slow`, match: '$contains($text, "pong")', timeoutSeconds: 1 })).toMatchObject({
        state: "down",
        matched: null,
        error: expect.stringMatching(/within 1 s$/) as unknown,
      });
      // Down by its status: the page isn't read.
      healthy = false;
      expect(await http({ url: page, match: '$contains($text, "page")' })).toMatchObject({ state: "down", status: 503, matched: null });
      // HEAD has no page.
      expect(() => defaultCatalog().get("http.check")!.input.parse({ url: ping, method: "HEAD", match: 'status = "ok"' })).toThrow(/match needs GET/);
    });

    it("reads an https certificate's expiry; a self-signed one is down unless its errors are ignored", async () => {
      // A self-signed certificate for 30 days, made here (never a key in the repository).
      const dir = mkdtempSync(join(tmpdir(), "storm-tls-"));
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", "/CN=nas.home.example", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
      const server = createHttpsServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) }, (_req, res) => res.writeHead(204).end());
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const url = `https://nas.home.example:${(server.address() as AddressInfo).port}/`;
      try {
        expect(await http({ url })).toMatchObject({ state: "down", status: null, error: expect.stringMatching(/self.signed/i) as unknown });
        const checked = await http({ url, ignoreTlsErrors: true });
        expect(checked).toMatchObject({ state: "up", status: 204, certDays: expect.any(Number) as unknown });
        expect(checked.certDays).toBeGreaterThanOrEqual(28);
        expect(checked.certExpires).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      } finally {
        await new Promise<void>((done) => server.close(() => done()));
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
