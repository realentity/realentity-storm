import { KeyRing, payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection } from "@realentity/storm-db";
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

/** An email as email.fetch reads it. */
const email = (n: number, from: string, subject: string, text: string) => ({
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
  text,
  attachments: [],
  account: null,
});
type Email = ReturnType<typeof email>;

/**
 * The model reading a booking as the fixtures write it: "<title>, ref <reference>, <start> to <end>, <place>, <price>
 * <currency>", "Cancelled" when it cancels; matched to the trip whose destination the place names.
 */
const read = (input: Record<string, unknown>) => {
  const item = input.item as Email;
  const found = /^(.+?), ref (\w+), (\S+) to (\S+), (.+?), (\d+) ([A-Z]{3})/.exec(item.text)!;
  const trips = input.trips as { name: string; destination: string }[];
  return {
    reference: found[2],
    title: found[1],
    kind: /Flight/.test(found[1]) ? "Flight" : "hotel",
    provider: item.from.split("@")[1],
    // "-": the email gives no time.
    start: found[3] === "-" ? "" : found[3],
    end: found[4] === "-" ? "" : found[4],
    place: found[5],
    price: found[6],
    currency: found[7],
    status: /Cancelled/.test(item.text) ? "Cancelled by the airline" : "booked",
    trip: trips.find((t) => found[5].includes(t.destination))?.name ?? "",
  };
};

// M73-T3: the Trips App run, not only tried: bookings from email kept and told, their reminders scheduled, moved
// and cancelled with them; a trip's briefing scheduled and sent with its weather; a trip's packing list
describe("examples/apps/trips.yaml", () => {
  const compiler = new PipelineCompiler(defaultCatalog());
  const appSource = exampleYaml("apps/trips.yaml");
  const definition = readAppSource(appSource);
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  let inbox: Email[];
  let steps: Record<string, Counting>;
  let emitted: EventJob[];
  let later: LaterStarts;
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
        const booking = (m: Email) => /ref \w+/.test(m.text);
        return {
          kept: messages.filter(booking),
          dropped: messages.filter((m) => !booking(m)),
          results: messages.map((m, index) => ({ index, label: booking(m) ? "booking" : "other", reason: "" })),
        };
      }),
      extract: new Counting("llm.extract", (input) => {
        const trips = JSON.parse(/My trips, to match the booking to: (.*)$/s.exec(input.instruction as string)![1]) as unknown;
        return { values: read({ item: input.content, trips }), missing: [], found: true };
      }),
      generate: new Counting("llm.generate", () => ({ text: "Sunny, 24°C." })),
      // Open-Meteo: the place found by its name (its results as items), then its forecast.
      fetchHttp: new Counting("http.fetch", (input) => {
        const url = String(input.url);
        const geocoding = url.includes("geocoding");
        const json = geocoding
          ? { results: [{ name: "Lisbon", latitude: 38.72, longitude: -9.14 }] }
          : { daily: { temperature_2m_max: [24] } };
        return {
          items: geocoding ? json.results : [],
          json,
          text: JSON.stringify(json),
          documents: [{ url, status: 200, notModified: false, contentType: "application/json", title: null, truncated: false }],
        };
      }),
      calendar: new Counting("calendar.create", () => ({
        created: true,
        eventId: "ev-1",
        link: "https://calendar.example/ev-1",
        meetLink: null,
        invited: [],
      })),
      telegram: new Counting("notify.telegram", () => ({ sent: true })),
    };
    later = new LaterStarts(db.client, { enqueueLater: () => Promise.resolve() });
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
  /** A run to its end, each act approved at its gate as the inbox does it; what it emits fires, and those runs too. */
  const finish = async (runId: string): Promise<string[]> => {
    const started: string[] = [];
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
  const nameOf = async (runId: string) =>
    (await db.client.run.findUniqueOrThrow({ where: { runId }, include: { pipelineVersion: { include: { pipeline: true } } } }))
      .pipelineVersion.pipeline.name;
  const pending = () =>
    db.client.scheduledStart.findMany({ where: { status: "PENDING" }, include: { pipeline: true }, orderBy: { fireAt: "asc" } });
  const trip = async (name: string, destination: string, start: string, end: string, notes = "") => {
    const item = { name, destination, start, end, notes };
    await createRow(db.client, { data: { appId, typeId: await typeIdOf(db.client, appId, "trip"), key: name, value: {}, mine: item } });
    return item;
  };
  const bookings = async () =>
    Object.fromEntries((await readItems(db.client, appId, "booking")).map((b) => [b.key, { stage: b.stage, ...b.value }]));

  it("a booking from email: matched to its trip, kept, in the calendar once acted, told; its reminder the day before; a change moves it, a cancellation cancels it", async () => {
    await saved("trip_booking_reminder");
    await saved("trip_booking_reminders");
    const bookingsVersion = await saved("trip_bookings");
    await trip("Lisbon, spring", "Lisbon", day(10), day(14));
    await trip("Rome, summer", "Rome", day(60), day(64));
    const departs = `${day(10)}T07:30:00Z`;
    inbox = [
      email(
        1,
        "booking@air.example",
        "Your flight",
        `Flight SOF → LIS, ref ABC123, ${departs} to ${day(10)}T10:05:00Z, Sofia → Lisbon, 240 EUR`,
      ),
      email(2, "news@shop.example", "Black Friday", "Everything 30% off this week."),
    ];

    const started = await finish(await runner.start(bookingsVersion, { trigger: "schedule", triggerData: {} }));
    // The trips reached the model to match the booking to; the newsletter didn't.
    expect(steps.extract.calls).toHaveLength(1);
    expect(steps.extract.calls[0].instruction).toContain("Rome, summer");
    const kept = await bookings();
    expect(Object.keys(kept)).toEqual(["ABC123"]);
    expect(kept.ABC123).toMatchObject({
      stage: "booked",
      title: "Flight SOF → LIS",
      kind: "flight",
      trip: "Lisbon, spring",
      price: 240,
      currency: "EUR",
      from: "booking@air.example",
      subject: "Your flight",
      message_id: "<1@mail.example>",
    });
    expect(steps.calendar.calls).toEqual([
      expect.objectContaining({ title: "Flight SOF → LIS", location: "Sofia → Lisbon", description: "air.example, reference ABC123" }),
    ]);
    expect(steps.telegram.calls.map((c) => c.text)).toEqual([
      expect.stringMatching(/^New booking: Flight SOF → LIS \(ABC123\), .+\. Trip: Lisbon, spring$/),
    ]);
    // The save told Booking reminders, which scheduled the reminder a day before the flight, by the booking's key.
    expect(await Promise.all(started.map(nameOf))).toEqual(["Booking reminders"]);
    const [reminder] = await pending();
    expect(reminder).toMatchObject({ key: "booking:ABC123", pipeline: { name: "Booking reminder" } });
    expect(reminder.fireAt.toISOString()).toBe(new Date(Date.parse(departs) - 86_400_000).toISOString());

    // A change (a new time): the same Booking, its reminder moved with it; the calendar and Telegram not told again.
    const moved = `${day(11)}T07:30:00Z`;
    inbox = [
      email(
        3,
        "booking@air.example",
        "Your flight has changed",
        `Flight SOF → LIS, ref ABC123, ${moved} to ${day(11)}T10:05:00Z, Sofia → Lisbon, 240 EUR`,
      ),
    ];
    await finish(await runner.start(bookingsVersion, { trigger: "schedule", triggerData: {} }));
    expect(Object.keys(await bookings())).toEqual(["ABC123"]);
    expect(steps.calendar.calls).toHaveLength(1);
    expect(steps.telegram.calls).toHaveLength(1);
    const [movedReminder] = await pending();
    expect(movedReminder.fireAt.toISOString()).toBe(new Date(Date.parse(moved) - 86_400_000).toISOString());
    expect(await db.client.scheduledStart.findUniqueOrThrow({ where: { scheduledStartId: reminder.scheduledStartId } })).toMatchObject({
      status: "CANCELLED",
      reason: "replaced by a newer flow.later with the same key",
    });

    // Its time come: what it is, where and its reference, on Telegram.
    const reminded = await due(movedReminder.scheduledStartId);
    await finish(reminded!);
    expect(steps.telegram.calls[1].text).toMatch(
      /^Tomorrow: Flight SOF → LIS, .+, Sofia → Lisbon\. Reference ABC123 \(air\.example\)\. A flight: check in online\.$/,
    );

    // A cancellation: the Booking cancelled, its reminder too.
    const again = await later.schedule({
      userId,
      pipeline: "trip_booking_reminder",
      pipelineId: movedReminder.pipelineId,
      fireAt: movedReminder.fireAt,
      data: {},
      key: "booking:ABC123",
      scheduledByRunId: reminded!,
    });
    inbox = [
      email(
        4,
        "booking@air.example",
        "Flight cancelled",
        `Flight SOF → LIS, ref ABC123, ${moved} to ${day(11)}T10:05:00Z, Sofia → Lisbon, 240 EUR. Cancelled.`,
      ),
    ];
    await finish(await runner.start(bookingsVersion, { trigger: "schedule", triggerData: {} }));
    expect((await bookings()).ABC123.stage).toBe("cancelled");
    expect(await db.client.scheduledStart.findUniqueOrThrow({ where: { scheduledStartId: again.scheduledStartId } })).toMatchObject({
      status: "CANCELLED",
    });
    expect(await pending()).toEqual([]);
    expect(steps.telegram.calls).toHaveLength(2);
  });

  it("a booking whose day before has passed gets no reminder; one with no trip that fits is kept with none; one with no time, no calendar event", async () => {
    await saved("trip_booking_reminder");
    await saved("trip_booking_reminders");
    const bookingsVersion = await saved("trip_bookings");
    inbox = [
      email(
        1,
        "stay@hotel.example",
        "Your stay",
        `Hotel Avenida, ref H77, ${new Date(Date.now() + 3_600_000).toISOString()} to ${day(3)}T10:00:00Z, Porto, 300 EUR`,
      ),
      email(2, "tickets@venue.example", "Your ticket", "Event Fado night, ref F5, - to -, Porto, 30 EUR"),
    ];
    await finish(await runner.start(bookingsVersion, { trigger: "schedule", triggerData: {} }));
    expect((await bookings()).H77).toMatchObject({ stage: "booked", kind: "hotel" });
    expect((await bookings()).H77).not.toHaveProperty("trip");
    expect((await bookings()).F5).not.toHaveProperty("start");
    expect(await pending()).toEqual([]);
    // Both told; only the one with a time in the calendar.
    expect(steps.calendar.calls.map((c) => c.title)).toEqual(["Hotel Avenida"]);
    expect(steps.telegram.calls.map((c) => c.text)).toEqual([expect.stringContaining("(F5)"), expect.stringContaining("(H77)")]);
  });

  it("a trip: its briefing at 09:00 three days before, moved with its dates; then its weather and booked bookings on Telegram", async () => {
    await saved("trip_briefing");
    await saved("trip_countdown");
    const lisbon = await trip("Lisbon, spring", "Lisbon", day(10), day(14), "a wedding");
    const bookingType = await typeIdOf(db.client, appId, "booking");
    await createRow(db.client, {
      data: {
        appId,
        typeId: bookingType,
        key: "ABC123",
        value: { reference: "ABC123", title: "Flight SOF → LIS", trip: lisbon.name },
        stage: "booked",
      },
    });
    await createRow(db.client, {
      data: {
        appId,
        typeId: bookingType,
        key: "X9",
        value: { reference: "X9", title: "Hotel Old", trip: lisbon.name },
        stage: "cancelled",
      },
    });
    await createRow(db.client, {
      data: {
        appId,
        typeId: bookingType,
        key: "R1",
        value: { reference: "R1", title: "Train to Rome", trip: "Rome, summer" },
        stage: "booked",
      },
    });
    // As the api tells it when the user adds a trip or changes it.
    const changed = (item: typeof lisbon): EventJob => ({
      userId,
      event: "entity.changed",
      data: { app: definition.title, appId, type: "trip", key: item.name, item, before: null, changed: ["start"], by: "me", stage: null },
      source: { depth: 0 },
    });
    const briefAt = (start: string) =>
      toInstant(`${new Date(Date.parse(start) - 3 * 86_400_000).toISOString().slice(0, 10)}T09:00`, defaultTimeZone()).toISOString();

    for (const runId of await triggers.fire(changed(lisbon))) await finish(runId);
    const [first] = await pending();
    expect(first).toMatchObject({ key: "trip:Lisbon, spring", pipeline: { name: "Briefing" } });
    expect(first.fireAt.toISOString()).toBe(briefAt(lisbon.start));

    const moved = { ...lisbon, start: day(12), end: day(16) };
    for (const runId of await triggers.fire(changed(moved))) await finish(runId);
    const [second] = await pending();
    expect(second.fireAt.toISOString()).toBe(briefAt(moved.start));
    expect(second.scheduledStartId).not.toBe(first.scheduledStartId);

    // A trip starting in two days: its briefing's time has passed, so none.
    for (const runId of await triggers.fire(changed({ ...lisbon, name: "Sofia, soon", start: day(2), end: day(4) }))) await finish(runId);
    expect((await pending()).map((p) => p.key)).toEqual(["trip:Lisbon, spring"]);

    await finish((await due(second.scheduledStartId))!);
    // The destination found by its name, its forecast at that place.
    expect(steps.fetchHttp.calls.map((c) => [c.url, c.query])).toEqual([
      ["https://geocoding-api.open-meteo.com/v1/search", { name: "Lisbon", count: "1" }],
      ["https://api.open-meteo.com/v1/forecast", expect.objectContaining({ latitude: "38.72", longitude: "-9.14", forecast_days: "16" })],
    ]);
    const context = steps.generate.calls[0].context as { trip: { name: string }; forecast: unknown; bookings: { reference: string }[] };
    expect(context.trip.name).toBe("Lisbon, spring");
    expect(context.forecast).toEqual([{ daily: { temperature_2m_max: [24] } }]);
    // Only the trip's booked bookings: not the cancelled one, not another trip's.
    expect(context.bookings.map((b) => b.reference)).toEqual(["ABC123"]);
    expect(steps.telegram.calls.map((c) => c.text)).toEqual(["Lisbon, spring starts in 3 days.\n\nSunny, 24°C."]);
  });

  it("Packing list, from a trip's button: its notes and booked bookings to the model, the list on Telegram", async () => {
    const packing = await saved("packing_list");
    const lisbon = await trip("Lisbon, spring", "Lisbon", day(10), day(14), "a wedding, cabin bag only");
    const bookingType = await typeIdOf(db.client, appId, "booking");
    await createRow(db.client, {
      data: {
        appId,
        typeId: bookingType,
        key: "ABC123",
        value: { reference: "ABC123", title: "Flight SOF → LIS", trip: lisbon.name },
        stage: "booked",
      },
    });
    await createRow(db.client, {
      data: {
        appId,
        typeId: bookingType,
        key: "X9",
        value: { reference: "X9", title: "Hotel Old", trip: lisbon.name },
        stage: "cancelled",
      },
    });
    // As the api starts it from the button.
    const runId = await runner.start(packing, {
      trigger: "manual",
      triggerData: { app: definition.title, type: "trip", key: lisbon.name, item: lisbon, action: "Packing list" },
    });
    await finish(runId);
    const context = steps.generate.calls[0].context as { trip: { notes: string }; bookings: { reference: string }[] };
    expect(context.trip.notes).toBe("a wedding, cabin bag only");
    expect(context.bookings.map((b) => b.reference)).toEqual(["ABC123"]);
    expect(steps.telegram.calls.map((c) => c.text)).toEqual(["Packing list: Lisbon, spring\n\nSunny, 24°C."]);
  });
});
