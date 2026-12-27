import { KeyRing, payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { type EventJob, type JobQueue } from "@realentity/storm-queue";
import { appAcronym, readAppSource } from "@realentity/storm-shared";
import { exampleYaml } from "@realentity/storm-shared/example-files";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { testDay, TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { Triggers } from "../src/runner/triggers";
import { SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { MapStep } from "../src/steps/map-alert-steps";
import { Counting, createVersion } from "./support/test-steps";
import { createRow, keepTypes, readItems, typeIdOf } from "./support/type-ids";

jest.setTimeout(60_000);

/** The date n days from now, as a date field holds it. */
const day = testDay;

/**
 * An email as email.fetch reads it. An inquiry carries what the model reads from it, as JSON: the stand-in model
 * gives it back (each field the model doesn't find, "").
 */
const email = (n: number, from: string, subject: string, read: Record<string, string> | string, thread = `<${n}@mail.example>`) => ({
  uid: n,
  messageId: `<${n}@mail.example>`,
  threadId: thread,
  inReplyTo: null,
  references: [],
  from,
  fromName: from.split("@")[0],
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
const FIELDS = ["summary", "budget", "currency", "deadline", "known_client"];

// M73-T3: the Clients App run, not only tried: inquiries kept as scored Leads by their thread; a proposal sent only to
// the Client set on the Lead, after its gate; a won Lead's invoice draft; sent invoices past due turned overdue once;
// the payment reminder to the Client's address
describe("examples/apps/clients.yaml", () => {
  const compiler = new PipelineCompiler(defaultCatalog());
  const appSource = exampleYaml("apps/clients.yaml");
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
          results: messages.map((m, index) => ({ index, label: about(m) ? "inquiry" : "other", reason: "" })),
        };
      }),
      extract: new Counting("llm.extract", (input) => {
        const read = JSON.parse((input.content as Email).text) as Record<string, string>;
        return { values: Object.fromEntries(FIELDS.map((f) => [f, read[f] ?? ""])), missing: [], found: true };
      }),
      // Each Lead scored as its email says (score, score_reason), the way llm.score answers: its scoreReason.
      score: new Counting("llm.score", (input) => {
        const said = (lead: Record<string, unknown>) =>
          JSON.parse(inbox.find((m) => m.messageId === lead.message_id)!.text) as { score: string; score_reason: string };
        const scored = (input.items as Record<string, unknown>[]).map((lead) => ({
          ...lead,
          score: Number(said(lead).score),
          scoreReason: said(lead).score_reason,
        }));
        return { scored, top: scored };
      }),
      generate: new Counting("llm.generate", () => ({ text: "Dear client, here is my proposal." })),
      send: new Counting("email.send", (input) => ({
        messageId: `<sent-${steps.send.calls.length}@mail.example>`,
        accepted: [input.to],
        from: "me@mail.example",
      })),
      telegram: new Counting("notify.telegram", () => ({ sent: true })),
    };
    runner = new PipelineRunner(
      db.client,
      defaultCatalog(),
      new ExecutorRegistry([new MapStep(), new SaveStep(db.client), new ReadStep(db.client), ...Object.values(steps)]),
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

  /** Its pipeline saved and enabled, as the Apps page saves it. */
  const saved = async (key: string) => {
    const versionId = await createVersion(db.client, userId, exampleYaml(`${key}.yaml`), compiler, { app: definition });
    await db.client.pipeline.updateMany({ where: { versions: { some: { pipelineVersionId: versionId } } }, data: { enabled: true } });
    return versionId;
  };
  /** A run to its end, each send approved at its gate as the inbox does it; what it emits fires, and those runs too. */
  const finish = async (runId: string): Promise<string[]> => {
    for (let status = await runner.advance(runId); status !== "DONE"; status = await runner.advance(runId)) {
      if (status !== "WAITING_FOR_USER") {
        const failed = await db.client.step.findMany({ where: { runId, error: { not: null } }, select: { stepKey: true, error: true } });
        throw new Error(`${status}: ${failed.map((f) => `${f.stepKey}: ${f.error}`).join("\n")}`);
      }
      for (const p of await db.client.proposal.findMany({ where: { runId, status: "PENDING_REVIEW" } })) {
        const finalPayload = p.originalPayload as Prisma.InputJsonValue;
        await db.client.proposal.update({
          where: { proposalId: p.proposalId },
          data: { status: "APPROVED", finalPayload, payloadHash: payloadHash(finalPayload) },
        });
      }
    }
    const started: string[] = [];
    for (const job of emitted.splice(0).filter((e) => e.source.runId === runId && e.event !== "run.finished")) {
      for (const next of await triggers.fire(job)) started.push(next, ...(await finish(next)));
    }
    return started;
  };
  const rows = async (type: string) =>
    Object.fromEntries((await readItems(db.client, appId, type)).map((r) => [r.key, { status: r.stage, ...r.value, ...r.mine }]));
  const row = async (
    type: string,
    key: string,
    stage: string | null,
    value: Record<string, unknown>,
    mine: Record<string, unknown> = {},
  ) => {
    await createRow(db.client, { data: { appId, typeId: await typeIdOf(db.client, appId, type), key, value, mine, stage } });
    return { ...value, ...mine, ...(stage ? { status: stage } : {}) };
  };
  const client = (name: string, address: string, extra: Record<string, unknown> = {}) =>
    row("client", name, null, {}, { name, email: address, ...extra });
  /** As the api starts a pipeline from a data item's button. */
  const button = async (versionId: string, type: string, key: string, item: Record<string, unknown>, action: string) =>
    finish(await runner.start(versionId, { trigger: "manual", triggerData: { app: definition.title, type, key, item, action } }));

  it("Inquiries: each becomes a scored Lead by its thread, told; a reply in the thread updates it, untold; my clients reach the model", async () => {
    await client("Acme", "ana@acme.example", { company: "Acme Ltd" });
    const version = await saved("client_inquiries");
    const read = async () => finish(await runner.start(version, { trigger: "schedule", triggerData: {} }));
    inbox = [
      email(1, "ana@acme.example", "A new booking API", {
        summary: "An API for bookings.",
        budget: "8000",
        currency: "EUR",
        deadline: day(60),
        known_client: "Acme",
        score: "85",
        score_reason: "An API, remote, with a budget.",
      }),
      email(2, "jobs@board.example", "10 new jobs for you", "Senior developer wanted, permanent."),
    ];
    await read();
    expect(steps.extract.calls[0].instruction).toContain("ana@acme.example");
    const leads = await rows("lead");
    expect(Object.keys(leads)).toEqual(["<1@mail.example>"]);
    expect(leads["<1@mail.example>"]).toMatchObject({
      status: "new",
      title: "A new booking API",
      from: "ana@acme.example",
      from_name: "ana",
      budget: 8000,
      deadline: day(60),
      known_client: "Acme",
      score: 85,
      message_id: "<1@mail.example>",
    });
    expect(steps.telegram.calls.map((c) => c.text)).toEqual([
      "New lead (85): A new booking API, from ana.\nAn API, remote, with a budget.",
    ]);

    // Her reply in the same thread: the same Lead, its budget updated, not told again.
    inbox = [
      email(
        3,
        "ana@acme.example",
        "Re: A new booking API",
        {
          summary: "An API for bookings, and an admin page.",
          budget: "9500",
          currency: "EUR",
          score: "88",
          score_reason: "More of the same.",
        },
        "<1@mail.example>",
      ),
    ];
    await read();
    expect(Object.keys(await rows("lead"))).toEqual(["<1@mail.example>"]);
    expect((await rows("lead"))["<1@mail.example>"]).toMatchObject({
      budget: 9500,
      score: 88,
      deadline: day(60),
      message_id: "<3@mail.example>",
    });
    expect(steps.telegram.calls).toHaveLength(1);
  });

  it("Send proposal: to the Client set on the Lead, never the inquiry's sender, after its gate; the Lead moves to proposal, my fields kept", async () => {
    await client("Acme", "billing@acme.example", { rate: 90, currency: "EUR" });
    const proposal = await saved("proposal");
    const lead = await row(
      "lead",
      "<1@mail.example>",
      "qualified",
      {
        thread: "<1@mail.example>",
        title: "A new booking API",
        from: "someone@elsewhere.example",
        message_id: "<3@mail.example>",
        budget: 8000,
      },
      { client: "Acme", notes: "call first" },
    );
    await button(proposal, "lead", "<1@mail.example>", lead, "Send proposal");
    expect((steps.generate.calls[0].context as { client: { rate: number } }).client.rate).toBe(90);
    expect(steps.send.calls).toEqual([
      expect.objectContaining({
        to: "billing@acme.example",
        subject: "Proposal: A new booking API",
        body: "Dear client, here is my proposal.",
        inReplyTo: "<3@mail.example>",
      }),
    ]);
    expect((await rows("lead"))["<1@mail.example>"]).toMatchObject({
      status: "proposal",
      client: "Acme",
      notes: "call first",
      budget: 8000,
    });
  });

  it("Send proposal: a Lead whose Client isn't there (none set, or one not added) sends nothing and stays qualified", async () => {
    // Another Client, never written to for this Lead.
    await client("Acme", "billing@acme.example");
    const proposal = await saved("proposal");
    for (const mine of [{}, { client: "Nobody" }]) {
      const lead = await row(
        "lead",
        "<2@mail.example>",
        "qualified",
        { thread: "<2@mail.example>", title: "A website", from: "x@y.example" },
        mine,
      );
      await button(proposal, "lead", "<2@mail.example>", lead, "Send proposal");
      expect(steps.send.calls).toEqual([]);
      expect((await rows("lead"))["<2@mail.example>"].status).toBe("qualified");
      await db.client.dataEntity.deleteMany({ where: { appId, key: "<2@mail.example>" } });
    }
  });

  it("Lead won: moved to won by the user, an Invoice draft due in 14 days with the budget as quoted, told; another change, none", async () => {
    await saved("lead_won");
    const item = {
      thread: "<lead-1@acme.example>",
      title: "A new booking API",
      budget: 8000,
      currency: "EUR",
      client: "Acme",
      status: "won",
    };
    // As the api tells it when the user moves the Lead.
    const changed = (stage: { from: string; to: string } | null): EventJob => ({
      userId,
      event: "entity.changed",
      data: { app: definition.title, appId, type: "lead", key: item.thread, item, before: null, changed: ["status"], by: "me", stage },
      source: { depth: 0 },
    });
    expect(await triggers.fire(changed({ from: "proposal", to: "lost" }))).toEqual([]);
    for (const runId of await triggers.fire(changed({ from: "proposal", to: "won" }))) await finish(runId);
    const number = `INV-${day(0).replaceAll("-", "")}-LEAD`;
    expect(await rows("invoice")).toEqual({
      "<lead-1@acme.example>": {
        status: "draft",
        lead: "<lead-1@acme.example>",
        number,
        client: "Acme",
        title: "A new booking API",
        quoted: 8000,
        currency: "EUR",
        issued: day(0),
        due: day(14),
      },
    });
    expect(steps.telegram.calls.map((c) => c.text)).toEqual([
      `Won: A new booking API. Invoice ${number} drafted, due ${day(14)}: set its amount on its page.`,
    ]);
  });

  it("Overdue invoices: the sent ones past due move to overdue and are told once; a draft, a paid one or one not yet due, not", async () => {
    const overdue = await saved("overdue_invoices");
    const invoice = (lead: string, stage: string, due: string) =>
      row("invoice", lead, stage, { lead, number: `INV-${lead}`, client: "Acme", due, currency: "EUR" }, { amount: 1200 });
    await invoice("a", "sent", day(-3));
    await invoice("b", "sent", day(5));
    await invoice("c", "draft", day(-3));
    await invoice("d", "paid", day(-3));
    await finish(await runner.start(overdue, { trigger: "schedule", triggerData: {} }));
    const invoices = await rows("invoice");
    expect(Object.fromEntries(Object.entries(invoices).map(([k, v]) => [k, v.status]))).toEqual({
      a: "overdue",
      b: "sent",
      c: "draft",
      d: "paid",
    });
    expect(invoices.a).toMatchObject({ amount: 1200 });
    expect(steps.telegram.calls.map((c) => c.text)).toEqual([
      `Overdue: invoice INV-a to Acme, due ${day(-3)}. Payment reminder is on its page.`,
    ]);
    await finish(await runner.start(overdue, { trigger: "schedule", triggerData: {} }));
    expect(steps.telegram.calls).toHaveLength(1);
  });

  it("Payment reminder: to the invoice's Client's address, after its gate, with the amount I set", async () => {
    await client("Acme", "billing@acme.example");
    await client("Other", "pay@other.example");
    const reminder = await saved("payment_reminder");
    const item = await row(
      "invoice",
      "a",
      "overdue",
      { lead: "a", number: "INV-a", client: "Acme", due: day(-3), currency: "EUR" },
      { amount: 1200 },
    );
    await button(reminder, "invoice", "a", item, "Payment reminder");
    expect((steps.generate.calls[0].context as { invoice: { amount: number } }).invoice.amount).toBe(1200);
    expect(steps.send.calls).toEqual([expect.objectContaining({ to: "billing@acme.example", subject: "Payment reminder: invoice INV-a" })]);
  });
});
