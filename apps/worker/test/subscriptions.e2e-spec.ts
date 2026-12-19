import { KeyRing } from "@realentity/storm-crypto";
import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type EventJob, type JobQueue } from "@realentity/storm-queue";
import { appAcronym, defaultTimeZone, readAppSource } from "@realentity/storm-shared";
import { exampleYaml } from "@realentity/storm-shared/example-files";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { LaterStarts } from "../src/runner/later";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { Triggers } from "../src/runner/triggers";
import { FilterStep, SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { FlowCancelStep, FlowLaterStep } from "../src/steps/flow-steps";
import { HistoryStep } from "../src/steps/history-step";
import { MapStep } from "../src/steps/map-alert-steps";
import { toInstant } from "../src/steps/time";
import { Counting, createVersion } from "./support/test-steps";
import { createRow, keepTypes, readItems, typeIdOf } from "./support/type-ids";

jest.setTimeout(60_000);

/** The date n days from now, as a date field holds it. */
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
/** 09:00 on that date, in the server's time zone, as the reminders are scheduled. */
const nineOn = (date: string) => toInstant(`${date}T09:00`, defaultTimeZone()).toISOString();

/**
 * An email as email.fetch reads it. A subscription's email carries what the model reads from it, as JSON: the
 * stand-in model gives it back (each field the model doesn't find, "").
 */
const email = (n: number, from: string, subject: string, read: Record<string, string> | string) => ({
  uid: n,
  messageId: `<${n}@mail.example>`,
  threadId: `<${n}@mail.example>`,
  inReplyTo: null,
  references: [],
  from,
  fromName: null,
  replyTo: from,
  to: ["me@mail.example"],
  cc: [],
  subject,
  date: "2026-12-01T09:00:00.000Z",
  text: typeof read === "string" ? read : JSON.stringify(read),
  attachments: [],
  account: null,
});
type Email = ReturnType<typeof email>;
const FIELDS = ["service", "plan", "price", "currency", "period", "last_charged", "next_renewal", "trial_ends", "status"];

// M73-T3: the Subscriptions App run, not only tried: each email merged into its Subscription with what it costs a
// month, a dearer price told; a reminder before a trial ends or a yearly renewal, moved and cancelled with it; the
// monthly review's totals; How to cancel
describe("examples/apps/subscriptions.yaml", () => {
  const compiler = new PipelineCompiler(defaultCatalog());
  const appSource = exampleYaml("apps/subscriptions.yaml");
  const definition = readAppSource(appSource);
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  let inbox: Email[];
  let steps: Record<string, Counting>;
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
    inbox = [];
    emitted = [];
    steps = {
      fetch: new Counting("email.fetch", () => ({ messages: inbox })),
      classify: new Counting("email.classify", (input) => {
        const messages = input.messages as Email[];
        const about = (m: Email) => m.text.startsWith("{");
        return {
          kept: messages.filter(about),
          dropped: messages.filter((m) => !about(m)),
          results: messages.map((m, index) => ({ index, label: about(m) ? "subscription" : "other", reason: "" })),
        };
      }),
      extract: new Counting("llm.extract", (input) => {
        const read = JSON.parse((input.content as Email).text) as Record<string, string>;
        return { values: Object.fromEntries(FIELDS.map((f) => [f, read[f] ?? ""])), missing: [], found: true };
      }),
      generate: new Counting("llm.generate", () => ({ text: "The review." })),
      telegram: new Counting("notify.telegram", () => ({ sent: true })),
    };
    const later = new LaterStarts(db.client, { enqueueLater: () => Promise.resolve() });
    runner = new PipelineRunner(
      db.client,
      defaultCatalog(),
      new ExecutorRegistry([
        new MapStep(),
        new SaveStep(db.client),
        new ReadStep(db.client),
        new FilterStep(),
        new HistoryStep(db.client),
        new FlowLaterStep(later),
        new FlowCancelStep(later),
        ...Object.values(steps),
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
      later,
    );
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.scheduledStart.deleteMany();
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
  /** A run to its end; what it emits fires, and those runs too. */
  const finish = async (runId: string): Promise<string[]> => {
    const status = await runner.advance(runId);
    if (status !== "DONE") {
      const failed = await db.client.step.findMany({ where: { runId, error: { not: null } }, select: { stepKey: true, error: true } });
      throw new Error(`${status}: ${failed.map((f) => `${f.stepKey}: ${f.error}`).join("\n")}`);
    }
    const started: string[] = [];
    for (const job of emitted.splice(0).filter((e) => e.source.runId === runId && e.event !== "run.finished")) {
      for (const next of await triggers.fire(job)) started.push(next, ...(await finish(next)));
    }
    return started;
  };
  /** A flow.later start whose time has come, as its job fires it then. */
  const due = async (scheduledStartId: string) => {
    await db.client.scheduledStart.update({ where: { scheduledStartId }, data: { fireAt: new Date() } });
    return triggers.fireLater({ scheduledStartId });
  };
  const pending = () => db.client.scheduledStart.findMany({ where: { status: "PENDING" }, orderBy: { key: "asc" } });
  const subscriptions = async () =>
    Object.fromEntries((await readItems(db.client, appId, "subscription")).map((s) => [s.key, { status: s.stage, ...s.value, ...s.mine }]));
  const subscription = async (id: string, stage: string, value: Record<string, unknown>, mine: Record<string, unknown> = {}) => {
    const item = { id, ...value };
    await createRow(db.client, {
      data: { appId, typeId: await typeIdOf(db.client, appId, "subscription"), key: id, value: item, mine, stage },
    });
    return { ...item, ...mine, status: stage };
  };

  it("each email merged into its Subscription with what it costs a month; a new one told; a dearer price told with the old one", async () => {
    await saved("renewal_reminder");
    await saved("renewal_watch");
    const version = await saved("subscriptions");
    const read = async () => finish(await runner.start(version, { trigger: "schedule", triggerData: {} }));
    inbox = [
      email(1, "info@stream.example", "Your receipt", {
        service: "Stream+",
        plan: "Premium",
        price: "15.99",
        currency: "EUR",
        period: "Monthly",
        last_charged: day(-2),
        next_renewal: day(28),
        status: "active",
      }),
      email(2, "billing@box.example", "Thanks for renewing", {
        service: "Box Cloud",
        price: "119.88 USD",
        currency: "USD",
        period: "yearly",
        next_renewal: day(30),
        status: "active",
      }),
      email(3, "hello@gym.example", "Your weekly pass", {
        service: "Gym",
        price: "12",
        currency: "EUR",
        period: "weekly",
        status: "active",
      }),
      email(4, "news@shop.example", "Black Friday", "Everything 30% off this week."),
    ];
    await read();
    expect(steps.extract.calls).toHaveLength(3);
    const kept = await subscriptions();
    expect(Object.keys(kept).sort()).toEqual(["boxcloud", "gym", "stream"]);
    expect(kept).toMatchObject({
      stream: {
        status: "active",
        service: "Stream+",
        plan: "Premium",
        price: 15.99,
        period: "monthly",
        monthly: 15.99,
        last_charged: day(-2),
      },
      boxcloud: { status: "active", price: 119.88, period: "yearly", monthly: 9.99, from: "billing@box.example" },
      gym: { status: "active", period: "weekly", monthly: 52 },
    });
    expect(steps.telegram.calls.map((c) => c.text)).toEqual([
      "New subscription: Stream+ Premium, 15.99 EUR (monthly), active.",
      "New subscription: Box Cloud , 119.88 USD (yearly), active.",
      "New subscription: Gym , 12 EUR (weekly), active.",
    ]);
    // The yearly one's reminder, seven days before it renews; none for the monthly or weekly ones.
    expect((await pending()).map((p) => [p.key, p.fireAt.toISOString()])).toEqual([["renewal:boxcloud", nineOn(day(23))]]);

    // A price change: the same Subscription, its plan, currency and period kept from before, told with the old price.
    inbox = [
      email(5, "info@stream.example", "Our prices are changing", {
        service: "Stream+",
        price: "17.99",
        period: "",
        status: "active",
      }),
    ];
    await read();
    expect((await subscriptions()).stream).toMatchObject({
      plan: "Premium",
      price: 17.99,
      period: "monthly",
      monthly: 17.99,
      subject: "Our prices are changing",
    });
    expect(steps.telegram.calls.slice(3).map((c) => c.text)).toEqual(["Stream+ costs more: 15.99 → 17.99 EUR (monthly)."]);

    // A cheaper one isn't told; a cancellation moves it to cancelled and ends its reminder.
    inbox = [
      email(6, "info@stream.example", "A discount for you", { service: "Stream+", price: "12.99", currency: "EUR", status: "active" }),
      email(7, "billing@box.example", "Sorry to see you go", { service: "Box Cloud", status: "cancelled" }),
    ];
    await read();
    expect(steps.telegram.calls).toHaveLength(4);
    expect((await subscriptions()).boxcloud).toMatchObject({ status: "cancelled", price: 119.88 });
    expect(await pending()).toEqual([]);
  });

  it("a trial: kept as a trial, its reminder two days before it ends; on Telegram with its price after", async () => {
    await saved("renewal_reminder");
    await saved("renewal_watch");
    const version = await saved("subscriptions");
    inbox = [
      email(1, "team@notes.example", "Your trial has started", {
        service: "Notes Pro",
        price: "4.99",
        currency: "EUR",
        period: "monthly",
        trial_ends: day(14),
        status: "trial",
      }),
    ];
    await finish(await runner.start(version, { trigger: "schedule", triggerData: {} }));
    expect((await subscriptions()).notespro).toMatchObject({ status: "trial", trial_ends: day(14), monthly: 4.99 });
    const [reminder] = await pending();
    expect([reminder.key, reminder.fireAt.toISOString()]).toEqual(["renewal:notespro", nineOn(day(12))]);
    await finish((await due(reminder.scheduledStartId))!);
    expect(steps.telegram.calls.at(-1)!.text).toBe(
      `Notes Pro: Its trial ends on ${day(14)}, then 4.99 EUR (monthly). Not using it? How to cancel is on its page.`,
    );
  });

  it("Renewal watch: past its day's 09:00 but not the date, in a few minutes; a date gone, none; moved with the date", async () => {
    await saved("renewal_reminder");
    const watch = await saved("renewal_watch");
    // As data.save or the user tells it.
    const changed = async (item: Record<string, unknown>) => {
      const runId = await runner.start(watch, {
        trigger: "event",
        triggerData: { app: definition.title, appId, type: "subscription", key: item.id, item },
      });
      await finish(runId);
    };
    const before = Date.now();
    await changed({ id: "soon", service: "Soon", status: "active", period: "yearly", next_renewal: day(3) });
    await changed({ id: "gone", service: "Gone", status: "trial", trial_ends: day(-2) });
    await changed({ id: "monthly", service: "Monthly", status: "active", period: "monthly", next_renewal: day(20) });
    const [soon] = await pending();
    expect(soon.key).toBe("renewal:soon");
    expect(soon.fireAt.getTime() - before).toBeGreaterThanOrEqual(9 * 60_000);
    expect(soon.fireAt.getTime() - before).toBeLessThan(11 * 60_000);
    expect(await pending()).toHaveLength(1);

    await changed({ id: "soon", service: "Soon", status: "active", period: "yearly", next_renewal: day(40) });
    expect((await pending()).map((p) => [p.key, p.fireAt.toISOString()])).toEqual([["renewal:soon", nineOn(day(33))]]);
    await changed({ id: "soon", service: "Soon", status: "cancelling", period: "yearly", next_renewal: day(40) });
    expect(await pending()).toEqual([]);
  });

  it("Review: what the paying ones cost a month and a year, per currency; the cancelled ones left out", async () => {
    await subscription(
      "stream",
      "active",
      { service: "Stream+", price: 15.99, currency: "EUR", period: "monthly", monthly: 15.99 },
      { notes: "watch it daily" },
    );
    await subscription("gym", "active", { service: "Gym", price: 12, currency: "EUR", period: "weekly", monthly: 52 });
    await subscription("boxcloud", "trial", { service: "Box Cloud", price: 119.88, currency: "USD", period: "yearly", monthly: 9.99 });
    await subscription("other", "active", { service: "Other", currency: "GBP" });
    await subscription("old", "cancelled", { service: "Old", price: 5, currency: "EUR", period: "monthly", monthly: 5 });
    await finish(await runner.start(await saved("subscription_review"), { trigger: "schedule", triggerData: {} }));
    const context = steps.generate.calls[0].context as { subscriptions: { service: string; notes?: string }[]; totals: unknown };
    // The dearest first, the user's notes with them.
    expect(context.subscriptions.map((s) => s.service)).toEqual(["Gym", "Stream+", "Box Cloud", "Other"]);
    expect(context.subscriptions[1].notes).toBe("watch it daily");
    expect(context.totals).toEqual([
      { currency: "EUR", month: 67.99, year: 815.88 },
      { currency: "USD", month: 9.99, year: 119.88 },
    ]);
    expect(steps.telegram.calls.map((c) => c.text)).toEqual(["Your subscriptions:\n\nThe review."]);
  });

  it("How to cancel: the steps on Telegram, the Subscription moved to cancelling, the user's notes kept, its reminder ended", async () => {
    await saved("renewal_reminder");
    const watch = await saved("renewal_watch");
    const cancel = await saved("cancel_subscription");
    const item = await subscription(
      "boxcloud",
      "active",
      { service: "Box Cloud", price: 119.88, currency: "USD", period: "yearly", next_renewal: day(30) },
      { notes: "hardly used" },
    );
    // Its reminder, as Renewal watch scheduled it.
    await finish(
      await runner.start(watch, {
        trigger: "event",
        triggerData: { app: definition.title, appId, type: "subscription", key: "boxcloud", item },
      }),
    );
    expect(await pending()).toHaveLength(1);

    // As the api starts it from the button.
    await finish(
      await runner.start(cancel, {
        trigger: "manual",
        triggerData: { app: definition.title, type: "subscription", key: "boxcloud", item, action: "How to cancel" },
      }),
    );
    expect((steps.generate.calls[0].context as { subscription: { service: string } }).subscription.service).toBe("Box Cloud");
    expect(steps.telegram.calls.map((c) => c.text)).toEqual(["Cancelling Box Cloud:\n\nThe review."]);
    expect((await subscriptions()).boxcloud).toMatchObject({ status: "cancelling", notes: "hardly used", price: 119.88 });
    expect(await pending()).toEqual([]);
  });
});
