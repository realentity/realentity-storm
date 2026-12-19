import { KeyRing, payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { type EventJob, type JobQueue } from "@realentity/storm-queue";
import { appAcronym, readAppSource } from "@realentity/storm-shared";
import { exampleYaml } from "@realentity/storm-shared/example-files";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { Triggers } from "../src/runner/triggers";
import { ReadStep } from "../src/steps/entity-steps";
import { AlertStep, MapStep } from "../src/steps/map-alert-steps";
import { Counting, createVersion } from "./support/test-steps";
import { createRow, keepTypes, typeIdOf, updateRows } from "./support/type-ids";

jest.setTimeout(60_000);

/** The date n days from now, as a date field holds it. */
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

// M73-T3: the Car App run, not only tried: each paper told once a month before it runs out, once a week before, a
// service once 1 000 km before, and once when renewed; each expiry date in the calendar
describe("examples/apps/car.yaml", () => {
  const compiler = new PipelineCompiler(defaultCatalog());
  const appSource = exampleYaml("apps/car.yaml");
  const definition = readAppSource(appSource);
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  let steps: Record<string, Counting>;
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
    steps = {
      calendar: new Counting("calendar.create", () => ({
        created: true,
        eventId: "ev-1",
        link: "https://calendar.example/ev-1",
        meetLink: null,
        invited: [],
      })),
      telegram: new Counting("notify.telegram", () => ({ sent: true })),
    };
    runner = new PipelineRunner(
      db.client,
      defaultCatalog(),
      new ExecutorRegistry([new MapStep(), new ReadStep(db.client), new AlertStep(db.client), ...Object.values(steps)]),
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
  /** A run to its end, each act approved at its gate as the inbox does it. */
  const finish = async (runId: string) => {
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
  };
  /** A data item of mine, as I add it on its page. */
  const mine = async (type: string, name: string, item: Record<string, unknown>) => {
    await createRow(db.client, {
      data: { appId, typeId: await typeIdOf(db.client, appId, type), key: name, value: {}, mine: { name, ...item } },
    });
    return { name, ...item };
  };
  const change = (name: string, item: Record<string, unknown>) =>
    updateRows(db.client, { where: { appId, key: name }, data: { mine: { name, ...item } } });

  it("Papers due: each paper told once at a month, once at a week, a service once at 1 000 km, once when renewed; one message each, not one a day", async () => {
    // Another vehicle, read first and with no mileage: a paper's service reads its own vehicle's; one due at a mileage
    // on a vehicle without one isn't told.
    await mine("vehicle", "Camper", { plate: "CA 9999" });
    await mine("paper", "Camper service", { vehicle: "Camper", kind: "service", due_km: 500 });
    await mine("vehicle", "Family car", { plate: "CA 1234", mileage: 50_000 });
    await mine("paper", "Insurance", { vehicle: "Family car", kind: "insurance", expires: day(20) });
    await mine("paper", "Vignette", { vehicle: "Family car", kind: "vignette", expires: day(100) });
    await mine("paper", "Service", { vehicle: "Family car", kind: "service", due_km: 50_999 });
    await mine("paper", "Licence", { kind: "licence", expires: day(25) });
    // The month's line at 30 days left, not 31.
    await mine("paper", "Inspection", { vehicle: "Family car", kind: "inspection", expires: day(30) });
    await mine("paper", "Green card", { vehicle: "Family car", kind: "insurance", expires: day(31) });
    await mine("paper", "Tax", { kind: "tax" });
    await mine("paper", "Registration", { vehicle: "Family car", kind: "registration", expires: day(0) });
    const due = await saved("car_papers_due");
    const run = async () => {
      await finish(await runner.start(due, { trigger: "schedule", triggerData: {} }));
      // In no particular order: sorted.
      return steps.telegram.calls
        .splice(0)
        .map((c) => c.text as string)
        .sort();
    };

    expect(await run()).toEqual([
      `Inspection (Family car) runs out on ${day(30)}: 30 days left.`,
      `Insurance (Family car) runs out on ${day(20)}: 20 days left.`,
      `Licence runs out on ${day(25)}: 25 days left.`,
      `Only 0 days left: Registration (Family car) runs out on ${day(0)}.`,
      `Registration (Family car) runs out on ${day(0)}: 0 days left.`,
      "Service (Family car) is due at 50999 km: 999 km to go.",
    ]);
    // The next morning, nothing new.
    expect(await run()).toEqual([]);

    // A week before (7 days left): once more, and only that.
    await change("Insurance", { vehicle: "Family car", kind: "insurance", expires: day(7) });
    expect(await run()).toEqual([`Only 7 days left: Insurance (Family car) runs out on ${day(7)}.`]);
    expect(await run()).toEqual([]);

    // Renewed (a later date): told once, whether its week's line was crossed or not; the week's line cleared too, so it
    // is told again next time.
    await change("Insurance", { vehicle: "Family car", kind: "insurance", expires: day(370) });
    await change("Licence", { kind: "licence", expires: day(400) });
    expect(await run()).toEqual([`Insurance (Family car) renewed: now until ${day(370)}.`, `Licence renewed: now until ${day(400)}.`]);
    await change("Insurance", { vehicle: "Family car", kind: "insurance", expires: day(6) });
    expect(await run()).toEqual([
      `Insurance (Family car) runs out on ${day(6)}: 6 days left.`,
      `Only 6 days left: Insurance (Family car) runs out on ${day(6)}.`,
    ]);

    // The service done (its due mileage moved on): not told; due again later, told again.
    await change("Service", { vehicle: "Family car", kind: "service", due_km: 65_000 });
    expect(await run()).toEqual([]);
    await change("Family car", { plate: "CA 1234", mileage: 64_500 });
    expect(await run()).toEqual(["Service (Family car) is due at 65000 km: 500 km to go."]);
  });

  it("Paper in calendar: a paper's expiry date I set goes into the calendar at 09:00 after its gate; a past one, or another field's change, nothing", async () => {
    await saved("paper_in_calendar");
    // As the api tells it when the user adds or changes a paper.
    const changed = (item: Record<string, unknown>, fields = ["expires"]): EventJob => ({
      userId,
      event: "entity.changed",
      data: { app: definition.title, appId, type: "paper", key: item.name, item, before: null, changed: fields, by: "me", stage: null },
      source: { depth: 0 },
    });
    const fire = async (job: EventJob) => {
      for (const runId of await triggers.fire(job)) await finish(runId);
    };
    const insurance = { name: "Insurance", vehicle: "Family car", kind: "insurance", provider: "Safe Co", expires: day(20) };
    await fire(changed(insurance));
    expect(steps.calendar.calls).toHaveLength(1);
    expect(steps.calendar.calls[0]).toMatchObject({
      title: "Runs out: Insurance",
      start: `${day(20)}T09:00`,
      durationMinutes: 30,
      description: "insurance Safe Co",
    });

    // Running out today is still ahead; yesterday isn't; nor is a change of its cost.
    await fire(changed({ ...insurance, expires: day(0) }));
    expect(steps.calendar.calls.at(-1)).toMatchObject({ start: `${day(0)}T09:00` });
    await fire(changed({ ...insurance, expires: day(-1) }));
    await fire(changed({ ...insurance, cost: 300 }, ["cost"]));
    await fire(changed({ ...insurance, expires: undefined }));
    expect(steps.calendar.calls).toHaveLength(2);
  });
});
