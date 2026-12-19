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
import { SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { FlowCancelStep, FlowLaterStep } from "../src/steps/flow-steps";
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
 * An email as email.fetch reads it. A shop's email carries what the model reads from it, as JSON: the stand-in model
 * gives it back (each field the model doesn't find, "").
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
const FIELDS = ["number", "shop", "items", "total", "currency", "ordered", "status", "return_by", "tracking", "tracking_url"];

// M73-T3: the Orders App run, not only tried: each shop's email merged into its Order and moving it forward, a return
// date 14 days after delivery unless the email gives one; the return reminder, moved and ended with the Order; Return it
describe("examples/apps/orders.yaml", () => {
  const compiler = new PipelineCompiler(defaultCatalog());
  const appSource = exampleYaml("apps/orders.yaml");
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
          results: messages.map((m, index) => ({ index, label: about(m) ? "order" : "other", reason: "" })),
        };
      }),
      extract: new Counting("llm.extract", (input) => {
        const read = JSON.parse((input.content as Email).text) as Record<string, string>;
        return { values: Object.fromEntries(FIELDS.map((f) => [f, read[f] ?? ""])), missing: [], found: true };
      }),
      generate: new Counting("llm.generate", () => ({ text: "Hello, I'd like to return order A100." })),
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
  const orders = async () =>
    Object.fromEntries((await readItems(db.client, appId, "order")).map((o) => [o.key, { status: o.stage, ...o.value, ...o.mine }]));
  const order = async (key: string, stage: string, value: Record<string, unknown>, mine: Record<string, unknown> = {}) => {
    const item = { order: key, ...value };
    await createRow(db.client, { data: { appId, typeId: await typeIdOf(db.client, appId, "order"), key, value: item, mine, stage } });
    return { ...item, ...mine, status: stage };
  };

  it("each shop's email merged into its Order, moving it forward; delivered, a return date 14 days on and its reminder; a refund ends it", async () => {
    await saved("return_reminder");
    const window = await saved("return_window");
    const version = await saved("orders");
    const read = async () => finish(await runner.start(version, { trigger: "schedule", triggerData: {} }));
    inbox = [
      email(1, "orders@shop.example", "Your order A100", {
        number: "A100",
        shop: "Shop",
        items: "Running shoes",
        total: "89.90",
        currency: "EUR",
        ordered: day(-5),
        status: "ordered",
      }),
      email(2, "news@shop.example", "New in", "The spring collection is here."),
      email(3, "orders@shop.example", "Thanks!", { shop: "Shop", status: "ordered" }),
    ];
    await read();
    // One without an order number isn't an Order; a new one isn't told.
    const kept = await orders();
    expect(Object.keys(kept)).toEqual(["shop.example/A100"]);
    expect(kept["shop.example/A100"]).toMatchObject({
      status: "ordered",
      number: "A100",
      items: "Running shoes",
      total: 89.9,
      ordered: day(-5),
      from: "orders@shop.example",
    });
    expect(steps.telegram.calls).toEqual([]);

    // Shipped, from the shop's mail domain: the same Order, what the first email said kept, told.
    inbox = [
      email(4, "noreply@mail.shop.example", "On its way", {
        number: "A100",
        status: "shipped",
        tracking: "TR1",
        tracking_url: "https://track.example/TR1",
      }),
    ];
    await read();
    expect((await orders())["shop.example/A100"]).toMatchObject({
      status: "shipped",
      items: "Running shoes",
      total: 89.9,
      tracking: "TR1",
      from: "noreply@mail.shop.example",
    });
    expect(steps.telegram.calls.map((c) => c.text)).toEqual(["Shop order A100: shipped. Running shoes"]);
    expect(await pending()).toEqual([]);

    // Delivered (the email doesn't say when: today), returnable for 14 days; its reminder three days before at 09:00.
    inbox = [email(5, "noreply@mail.shop.example", "Delivered", { number: "A100", status: "delivered" })];
    await read();
    expect((await orders())["shop.example/A100"]).toMatchObject({ status: "delivered", delivered: day(0), return_by: day(14) });
    expect(steps.telegram.calls.at(-1)!.text).toBe("Shop order A100: delivered. Running shoes");
    const [reminder] = await pending();
    expect([reminder.key, reminder.fireAt.toISOString()]).toEqual(["return:shop.example/A100", nineOn(day(11))]);
    await finish((await due(reminder.scheduledStartId))!);
    expect(steps.telegram.calls.at(-1)!.text).toBe(
      `Return window: Shop order A100 (Running shoes) can be returned until ${day(14)}. Keeping it? Mark Keep on its page; returning it? Return it is there too.`,
    );

    // An old shipping email read again never moves it back; a refund moves it to returned and ends any reminder.
    inbox = [email(4, "noreply@mail.shop.example", "On its way", { number: "A100", status: "shipped", tracking: "TR1" })];
    await read();
    // ... and isn't told: only a move is.
    expect((await orders())["shop.example/A100"].status).toBe("delivered");
    expect(steps.telegram.calls).toHaveLength(3);
    // Its reminder again, as when the Order changed after it fired.
    await finish(
      await runner.start(window, {
        trigger: "event",
        triggerData: { app: definition.title, appId, type: "order", key: "shop.example/A100", item: (await orders())["shop.example/A100"] },
      }),
    );
    expect(await pending()).toHaveLength(1);
    inbox = [email(6, "orders@shop.example", "Your refund", { number: "A100", status: "refunded" })];
    await read();
    expect((await orders())["shop.example/A100"].status).toBe("returned");
    expect(await pending()).toEqual([]);
  });

  it("a first email that says delivered, with the return date it gives: delivered from the start, returnable until then", async () => {
    await saved("return_reminder");
    await saved("return_window");
    const version = await saved("orders");
    inbox = [
      email(1, "hello@books.example", "Delivered: order 77", {
        number: "77",
        shop: "Books",
        items: "A novel",
        status: "Delivered",
        return_by: day(30),
      }),
    ];
    await finish(await runner.start(version, { trigger: "schedule", triggerData: {} }));
    expect((await orders())["books.example/77"]).toMatchObject({ status: "delivered", delivered: day(0), return_by: day(30) });
    expect((await pending()).map((p) => p.fireAt.toISOString())).toEqual([nineOn(day(27))]);
  });

  it("a delivered Order delivered again (another email that says so) keeps its delivery date and return window", async () => {
    await order("shop.example/A100", "delivered", { number: "A100", shop: "Shop", delivered: day(-3), return_by: day(11) });
    inbox = [email(1, "orders@shop.example", "Delivered", { number: "A100", status: "delivered" })];
    await finish(await runner.start(await saved("orders"), { trigger: "schedule", triggerData: {} }));
    expect((await orders())["shop.example/A100"]).toMatchObject({
      status: "delivered",
      delivered: day(-3),
      return_by: day(11),
      subject: "Delivered",
    });
  });

  it("Return window: soon when its day's 09:00 has passed; none once the date is gone, kept or cancelled; moved with the date", async () => {
    await saved("return_reminder");
    const window = await saved("return_window");
    // As data.save or the user tells it.
    const changed = async (item: Record<string, unknown>) =>
      finish(
        await runner.start(window, {
          trigger: "event",
          triggerData: { app: definition.title, appId, type: "order", key: item.order, item },
        }),
      );
    const before = Date.now();
    await changed({ order: "a/1", number: "1", status: "delivered", return_by: day(1) });
    await changed({ order: "a/2", number: "2", status: "delivered", return_by: day(-1) });
    await changed({ order: "a/3", number: "3", status: "shipped", return_by: day(20) });
    await changed({ order: "a/4", number: "4", status: "delivered", return_by: day(20), keep: true });
    await changed({ order: "a/5", number: "5", status: "delivered" });
    const [soon] = await pending();
    expect(soon.key).toBe("return:a/1");
    expect(soon.fireAt.getTime() - before).toBeGreaterThanOrEqual(9 * 60_000);
    expect(soon.fireAt.getTime() - before).toBeLessThan(11 * 60_000);
    expect(await pending()).toHaveLength(1);

    await changed({ order: "a/1", number: "1", status: "delivered", return_by: day(20) });
    expect((await pending()).map((p) => [p.key, p.fireAt.toISOString()])).toEqual([["return:a/1", nineOn(day(17))]]);
    // Marked Keep on its page: the reminder ended.
    await changed({ order: "a/1", number: "1", status: "delivered", return_by: day(20), keep: true });
    expect(await pending()).toEqual([]);
    for (const status of ["returning", "cancelled"]) {
      await changed({ order: "a/1", number: "1", status: "delivered", return_by: day(20) });
      await changed({ order: "a/1", number: "1", status, return_by: day(20) });
      expect(await pending()).toEqual([]);
    }
  });

  it("Return it: a request to send the shop on Telegram, the Order moved to returning, the user's fields kept, its reminder ended", async () => {
    await saved("return_reminder");
    const window = await saved("return_window");
    const request = await saved("return_request");
    const item = await order(
      "shop.example/A100",
      "delivered",
      { number: "A100", shop: "Shop", items: "Running shoes", return_by: day(10) },
      { notes: "too small", keep: false },
    );
    await finish(
      await runner.start(window, { trigger: "event", triggerData: { app: definition.title, appId, type: "order", key: item.order, item } }),
    );
    expect(await pending()).toHaveLength(1);

    // As the api starts it from the button.
    await finish(
      await runner.start(request, {
        trigger: "manual",
        triggerData: { app: definition.title, type: "order", key: item.order, item, action: "Return it" },
      }),
    );
    expect((steps.generate.calls[0].context as { order: { number: string } }).order.number).toBe("A100");
    expect(steps.telegram.calls.map((c) => c.text)).toEqual([
      "Returning Shop order A100. A request to send them:\n\nHello, I'd like to return order A100.",
    ]);
    expect((await orders())["shop.example/A100"]).toMatchObject({
      status: "returning",
      notes: "too small",
      keep: false,
      items: "Running shoes",
    });
    expect(await pending()).toEqual([]);
  });
});
