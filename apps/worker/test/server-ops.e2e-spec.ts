import { KeyRing } from "@realentity/storm-crypto";
import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type EventJob, type JobQueue } from "@realentity/storm-queue";
import { appAcronym, readAppSource } from "@realentity/storm-shared";
import { exampleYaml } from "@realentity/storm-shared/example-files";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { Triggers } from "../src/runner/triggers";
import { FilterStep, SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { AlertStep, MapStep } from "../src/steps/map-alert-steps";
import { Counting, createVersion } from "./support/test-steps";
import { createRow, keepTypes, readItem, readItems, saveRow, typeIdOf, updateRows } from "./support/type-ids";

jest.setTimeout(60_000);

// M73-T3: the Server ops App's pipelines no test ran: an outside monitor's alerts, the database checks and the database
// out of reach, each opening an Incident once and resolving it; the week in numbers
describe("examples/apps/server-ops.yaml", () => {
  const compiler = new PipelineCompiler(defaultCatalog());
  const appSource = exampleYaml("apps/server-ops.yaml");
  const definition = readAppSource(appSource);
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  /** What the database's checks answer; a string: the query fails with it. */
  let checks: { name: string; value: number }[] | string;
  let query: Counting;
  let telegram: Counting;
  let emitted: EventJob[];
  let runner: PipelineRunner;
  let triggers: Triggers;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(async () => {
    const app = await db.client.app.create({ data: { userId, name: definition.title, acronym: appAcronym(definition) } });
    const version = await db.client.appVersion.create({ data: { appId: app.appId, version: 1, definition: {}, source: appSource } });
    await db.client.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(db.client, app.appId);
    appId = app.appId;
    checks = [];
    emitted = [];
    query = new Counting("db.query", () => {
      if (typeof checks === "string") throw new Error(checks);
      return { items: checks, rows: checks.length, truncated: false, columns: ["name", "value"] };
    });
    telegram = new Counting("notify.telegram", () => ({ sent: true }));
    runner = new PipelineRunner(
      db.client,
      defaultCatalog(),
      new ExecutorRegistry([
        new MapStep(),
        new SaveStep(db.client),
        new ReadStep(db.client),
        new FilterStep(),
        new AlertStep(db.client),
        query,
        telegram,
      ]),
      undefined,
      undefined,
      undefined,
      (job) => Promise.resolve(void emitted.push(job)),
    );
    // The runs it starts are advanced here, not through the queue.
    triggers = new Triggers(
      db.client,
      runner,
      { enqueueRun: () => Promise.resolve() } as unknown as JobQueue,
      KeyRing.fromEnv(process.env),
    );
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  /** Its pipeline saved and enabled, as the Apps page saves it: the one it names saved first. */
  const saved = async (key: string) => {
    const versionId = await createVersion(db.client, userId, exampleYaml(`${key}.yaml`), compiler, { app: definition });
    await db.client.pipeline.updateMany({ where: { versions: { some: { pipelineVersionId: versionId } } }, data: { enabled: true } });
    return versionId;
  };
  /** A run to its end (or its failure); what it emits fires, and those runs too. */
  const finish = async (runId: string, expected = "DONE") => {
    const status = await runner.advance(runId);
    if (status !== expected) {
      const failed = await db.client.step.findMany({ where: { runId, error: { not: null } }, select: { stepKey: true, error: true } });
      throw new Error(`${status}: ${failed.map((f) => `${f.stepKey}: ${f.error}`).join("\n")}`);
    }
    for (const job of emitted.splice(0).filter((e) => e.source.runId === runId)) {
      for (const next of await triggers.fire(job)) await finish(next);
    }
  };
  /** By what they are about, then when they started. */
  const incidents = async (): Promise<Record<string, unknown>[]> =>
    (await readItems(db.client, appId, "incident"))
      .map((r): Record<string, unknown> => ({ status: r.stage, ...r.value }))
      .sort((x, y) => String(x.subject).localeCompare(String(y.subject)) || String(x.started_at).localeCompare(String(y.started_at)));
  const told = () => telegram.calls.splice(0).map((c) => c.text);

  it("Monitor alerts: an Uptime Kuma or a plain alert opens an Incident once, a second updates it, up again resolves it; what isn't an alert, nothing", async () => {
    const alerts = await saved("monitor_alerts");
    const alert = (body: unknown) =>
      runner
        .start(alerts, { trigger: "webhook", triggerData: { body, event: null, receivedAt: new Date().toISOString() } })
        .then((runId) => finish(runId));

    await alert({ monitor: { name: "NAS", url: "https://nas.home.example" }, heartbeat: { status: 0, msg: "Timeout" } });
    expect(await incidents()).toEqual([
      expect.objectContaining({
        status: "open",
        title: "NAS is down",
        source: "monitor",
        subject: "NAS",
        detail: "Timeout",
        url: "https://nas.home.example/",
      }),
    ]);
    expect(told()).toEqual(["Down: NAS. Timeout\nhttps://nas.home.example/"]);

    // Still down: the same Incident, its detail the latest, not told again.
    await alert({ monitor: { name: "NAS" }, heartbeat: { status: 0, msg: "Connection refused" } });
    expect(await incidents()).toEqual([expect.objectContaining({ status: "open", detail: "Connection refused" })]);
    expect(told()).toEqual([]);

    // Up again 45 minutes after it went down: resolved, with how long it lasted.
    const [down] = await incidents();
    const started = new Date(Date.now() - 45 * 60_000).toISOString();
    await updateRows(db.client, {
      where: { appId, key: down.id as string },
      data: { value: { ...down, status: undefined, started_at: started } },
    });
    await alert({ monitor: { name: "NAS" }, heartbeat: { status: 1, msg: "OK" } });
    const [resolved] = await incidents();
    expect(resolved).toMatchObject({ status: "resolved", minutes: 45, resolved_at: expect.any(String) as unknown });
    expect(told()).toEqual(["Up again: NAS, after 45 minutes."]);

    // A plain alert ("firing" is down); up with nothing open, and a body that names no monitor, do nothing.
    await alert({ monitor: "api", status: "firing", message: "5xx above 5%", url: "https://api.example.com" });
    await alert({ name: "web", status: "up" });
    await alert({ hello: "world" });
    await alert({ status: "down", message: "but of what?" });
    expect((await incidents()).map((i) => [i.subject, i.status])).toEqual([
      ["api", "open"],
      ["NAS", "resolved"],
    ]);
    expect(told()).toEqual(["Down: api. 5xx above 5%\nhttps://api.example.com/"]);
    await alert({ monitor: "api", status: "UP" });
    expect((await incidents()).map((i) => i.status)).toEqual(["resolved", "resolved"]);
  });

  it("Monitor alerts: a push monitor's report is kept on it, its incidents left to Check monitors; no monitor made from a webhook", async () => {
    await saveRow(db.client, appId, "monitor", { key: "backup", value: { name: "backup" }, mine: { kind: "push", max_age_hours: 26 } });
    const alerts = await saved("monitor_alerts");
    const alert = (body: unknown) =>
      runner
        .start(alerts, { trigger: "webhook", triggerData: { body, event: null, receivedAt: new Date().toISOString() } })
        .then((runId) => finish(runId));
    const backup = async () => (await readItem(db.client, appId, "monitor", "backup")).value;

    await alert({ monitor: "backup", status: "down", message: "disk full" });
    expect(await backup()).toMatchObject({ name: "backup", reported: "down", report_message: "disk full", reported_at: expect.any(String) as unknown });
    expect(await incidents()).toEqual([]);
    expect(told()).toEqual([]);

    // Up, without a message: the old one cleared. Uptime Kuma's shape too.
    await alert({ monitor: "backup", status: "up" });
    expect(await backup()).toMatchObject({ reported: "up" });
    expect(await backup()).not.toHaveProperty("report_message");
    await alert({ monitor: { name: "backup" }, heartbeat: { status: 0, msg: "Timeout" } });
    expect(await backup()).toMatchObject({ reported: "down", report_message: "Timeout" });

    // Neither up nor down: not a report. Another name: an outside monitor's alert, as before; never a monitor.
    await alert({ monitor: "backup", status: "pending" });
    expect(await backup()).toMatchObject({ reported: "down" });
    await alert({ monitor: "web", status: "down", message: "5xx" });
    expect((await incidents()).map((i) => [i.subject, i.status])).toEqual([["web", "open"]]);
    expect(told()).toEqual(["Down: web. 5xx\n"]);
    expect((await readItems(db.client, appId, "monitor")).map((m) => m.key)).toEqual(["backup"]);
  });

  it("Database check and Database down: a check above 0 opens an Incident once, back at 0 resolves it; the check failing opens one, a check that works resolves it", async () => {
    const check = await saved("database_check");
    await saved("database_down");
    const run = async () => {
      const runId = await runner.start(check, { trigger: "schedule", triggerData: {} });
      await finish(runId, typeof checks === "string" ? "FAILED" : "DONE");
    };

    checks = [
      { name: "Orders stuck for 30 minutes", value: 0 },
      { name: "Jobs failed in the last hour", value: 1 },
    ];
    await run();
    // The App's own database, by its slot.
    expect(query.calls[0].connection).toBe("{{cred:database}}");
    expect(await incidents()).toEqual([
      expect.objectContaining({
        status: "open",
        title: "Jobs failed in the last hour: 1",
        source: "database",
        detail: "Jobs failed in the last hour is 1, fine at 0.",
      }),
    ]);
    expect(told()).toEqual([expect.stringMatching(/^Database checks:\n.*Jobs failed in the last hour/)]);
    checks = [
      { name: "Orders stuck for 30 minutes", value: 0 },
      { name: "Jobs failed in the last hour", value: 5 },
    ];
    await run();
    expect(await incidents()).toHaveLength(1);
    expect(told()).toEqual([]);

    // The database out of reach: one Incident for it, however many checks fail.
    checks = "connect ECONNREFUSED 10.0.0.5:5432";
    await run();
    await run();
    expect((await incidents()).map((i) => [i.subject, i.status])).toEqual([
      ["connection", "open"],
      ["Jobs failed in the last hour", "open"],
    ]);
    expect(told()).toEqual([expect.stringMatching(/^The database check fails: .*ECONNREFUSED/)]);

    // Back, and the jobs fine again: both resolved.
    checks = [
      { name: "Orders stuck for 30 minutes", value: 0 },
      { name: "Jobs failed in the last hour", value: 0 },
    ];
    await run();
    expect((await incidents()).map((i) => i.status)).toEqual(["resolved", "resolved"]);
    expect(told()).toEqual([expect.stringMatching(/^Database checks:\n.*Jobs failed in the last hour.*back/)]);
  });

  it("Week: last week's incidents per source, how long they lasted, the longest, and what is still open", async () => {
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const incident = async (id: string, value: Record<string, unknown>, stage: string) =>
      createRow(db.client, {
        data: { appId, typeId: await typeIdOf(db.client, appId, "incident"), key: id, value: { id, ...value }, stage },
      });
    await incident("a", { title: "NAS is down", source: "monitor", started_at: at(2), minutes: 30 }, "resolved");
    await incident("b", { title: "API is down", source: "monitor", started_at: at(3), minutes: 90 }, "resolved");
    await incident("c", { title: "Jobs failed: 3", source: "database", started_at: at(1) }, "open");
    await incident("e", { title: "Disk 90%", source: "monitor", started_at: at(1.5), minutes: 0 }, "acknowledged");
    await incident("d", { title: "Old outage", source: "monitor", started_at: at(10), minutes: 600 }, "resolved");
    const week = await saved("ops_week");
    await finish(await runner.start(week, { trigger: "schedule", triggerData: {} }));
    expect(told()).toEqual([
      "Incidents last week: 4 (database 1, monitor 3)\nDown for 120 minutes in all\nThe longest: API is down, 90 minutes\n2 still open: Jobs failed: 3; Disk 90%",
    ]);

    // A quiet week.
    await db.client.dataEntity.deleteMany({ where: { appId, key: { in: ["a", "b", "c", "e"] } } });
    await finish(await runner.start(week, { trigger: "schedule", triggerData: {} }));
    expect(told()).toEqual(["Incidents last week: 0\nDown for 0 minutes in all\nNothing open"]);
  });
});
