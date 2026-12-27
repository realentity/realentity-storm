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
import { DedupeStep, FilterStep, SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { HistoryStep } from "../src/steps/history-step";
import { MapStep } from "../src/steps/map-alert-steps";
import { Counting, createVersion } from "./support/test-steps";
import { createRow, keepTypes, readItems, typeIdOf, updateRows } from "./support/type-ids";

jest.setTimeout(60_000);

/** A listing as the site's recipe reads it: its price, rooms and size as the page writes them. */
const listing = (n: number, title: string, price: string, rooms = "2 rooms", size = "65 m²") => ({
  url: `https://listings.example/a/${n}`,
  title,
  price,
  rooms,
  size,
  area: "Center",
  agency: "Homes Ltd",
});
type Listing = ReturnType<typeof listing>;

// M73-T3: the Apartments App run, not only tried: listings marked against what I look for and kept, their prices,
// rooms and sizes as numbers; new matches and a favorite's price drop told; a viewing asked of the Agent I set, after
// its gate; a viewing time I set in the calendar; my favorites compared
describe("examples/apps/apartments.yaml", () => {
  const compiler = new PipelineCompiler(defaultCatalog());
  const appSource = exampleYaml("apps/apartments.yaml");
  const definition = readAppSource(appSource);
  let db: PrismaConnection;
  let userId: string;
  let appId: string;
  let site: Listing[];
  /** How the model marks each listing, by its address: match unless said. */
  let fits: Record<string, string>;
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
    site = [];
    fits = {};
    emitted = [];
    steps = {
      extract: new Counting("browser.extract", () => ({ items: site, pages: 1 })),
      classify: new Counting("llm.classify", (input) => {
        const items = input.items as Listing[];
        const label = (l: Listing) => fits[l.url] ?? "match";
        return {
          kept: items.filter((l) => label(l) !== "no"),
          dropped: items.filter((l) => label(l) === "no"),
          results: items.map((l, index) => ({ index, label: label(l), reason: `${label(l)}: the reason` })),
        };
      }),
      generate: new Counting("llm.generate", () => ({ text: "The text." })),
      send: new Counting("email.send", (input) => ({ messageId: "<sent@mail.example>", accepted: [input.to], from: "me@mail.example" })),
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
      new ExecutorRegistry([
        new MapStep(),
        new SaveStep(db.client),
        new ReadStep(db.client),
        new DedupeStep(db.client),
        new FilterStep(),
        new HistoryStep(db.client),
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
  /** A run to its end, each act approved at its gate as the inbox does it; what it emits fires, and those runs too. */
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
  const listings = async (): Promise<Record<string, Record<string, unknown>>> =>
    Object.fromEntries((await readItems(db.client, appId, "listing")).map((r) => [r.key, { status: r.stage, ...r.value, ...r.mine }]));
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
  const search = () =>
    row("search", "Center", null, {}, { name: "Center", areas: ["Center"], max_price: 1300, currency: "EUR", min_rooms: 2, enabled: true });
  /** As the api starts a pipeline from a data item's button. */
  const button = async (versionId: string, key: string, item: Record<string, unknown>, action: string) =>
    finish(
      await runner.start(versionId, { trigger: "manual", triggerData: { app: definition.title, type: "listing", key, item, action } }),
    );

  it("Listings: each new one marked and kept with its price, rooms and size as numbers; one that doesn't fit, rejected; the matches told", async () => {
    await search();
    await row("search", "Old", null, {}, { name: "Old", areas: ["North"], enabled: false });
    const version = await saved("listings");
    site = [
      listing(1, "Bright 2-room", "1 200 €"),
      listing(2, "Loft", "€1.150,50", "3", "80,5 m²"),
      listing(3, "Studio", "Price on request", "1 room", "30 m²"),
      listing(4, "Big house", "$2,400.00", "5 rooms", "140 m²"),
    ];
    fits = { [site[2].url]: "maybe", [site[3].url]: "no" };
    await finish(await runner.start(version, { trigger: "schedule", triggerData: {} }));
    // What I look for, the enabled Search only, reached the model.
    expect(steps.classify.calls[0].instruction).toContain('"max_price":1300');
    expect(steps.classify.calls[0].instruction).not.toContain("North");
    const kept = await listings();
    expect(Object.values(kept).map((l) => [l.title, l.status, l.fit, l.price, l.currency, l.rooms, l.size])).toEqual([
      ["Bright 2-room", "new", "match", 1200, "EUR", 2, 65],
      ["Loft", "new", "match", 1150.5, "EUR", 3, 80.5],
      ["Studio", "new", "maybe", undefined, undefined, 1, 30],
      ["Big house", "rejected", "no", 2400, "USD", 5, 140],
    ]);
    expect(kept[site[3].url].fit_reason).toBe("no: the reason");
    expect(steps.telegram.calls.map((c) => c.text)).toEqual([
      `New: Bright 2-room, 1200 EUR, Center.\nmatch: the reason\n${site[0].url}`,
      `New: Loft, 1150.5 EUR, Center.\nmatch: the reason\n${site[1].url}`,
    ]);

    // Read again: nothing new is marked or told; a favorite that got cheaper is, one I haven't marked isn't.
    await updateRows(db.client, { where: { appId, key: site[0].url }, data: { stage: "favorite" } });
    site = [listing(1, "Bright 2-room", "1 100 €"), listing(2, "Loft", "€1.100", "3", "80,5 m²"), ...site.slice(2)];
    await finish(await runner.start(version, { trigger: "schedule", triggerData: {} }));
    expect(steps.classify.calls).toHaveLength(1);
    expect(steps.telegram.calls.slice(2).map((c) => c.text)).toEqual([`Cheaper: Bright 2-room, 1200 → 1 100 €\n${site[0].url}`]);
  });

  it("Ask for a viewing: to the Agent set on the Listing, after its gate; it moves to contacted, my fields kept; with no such Agent, nothing", async () => {
    await row("agent", "Mia", null, {}, { name: "Mia", email: "mia@homes.example", notes: "Weekday evenings" });
    await row("agent", "Other", null, {}, { name: "Other", email: "other@homes.example" });
    const ask = await saved("ask_for_viewing");
    const url = "https://listings.example/a/1";
    const item = await row(
      "listing",
      url,
      "favorite",
      { url, title: "Bright 2-room", area: "Center" },
      { agent: "Mia", notes: "near the park" },
    );
    await button(ask, url, item, "Ask for a viewing");
    expect((steps.generate.calls[0].context as { agent: { notes: string } }).agent.notes).toBe("Weekday evenings");
    expect(steps.send.calls).toEqual([
      expect.objectContaining({ to: "mia@homes.example", subject: "Viewing: Bright 2-room", body: "The text." }),
    ]);
    expect((await listings())[url]).toMatchObject({ status: "contacted", agent: "Mia", notes: "near the park", title: "Bright 2-room" });

    const other = "https://listings.example/a/2";
    const unset = await row("listing", other, "favorite", { url: other, title: "Loft" }, { agent: "Nobody" });
    await button(ask, other, unset, "Ask for a viewing");
    expect(steps.send.calls).toHaveLength(1);
    expect((await listings())[other].status).toBe("favorite");
  });

  it("Viewing: a time I set goes into the calendar after its gate and moves the Listing to viewing; a past or cleared one, nothing", async () => {
    await saved("viewing");
    const url = "https://listings.example/a/1";
    const at = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const item = await row("listing", url, "contacted", { url, title: "Bright 2-room", area: "Center" }, { agent: "Mia", viewing_at: at });
    // As the api tells it when the user sets a field of the form.
    const changed = (viewing: Record<string, unknown>, fields = ["viewing_at"]): EventJob => ({
      userId,
      event: "entity.changed",
      data: {
        app: definition.title,
        appId,
        type: "listing",
        key: url,
        item: viewing,
        before: null,
        changed: fields,
        by: "me",
        stage: null,
      },
      source: { depth: 0 },
    });
    expect(await triggers.fire(changed(item, ["notes"]))).toEqual([]);
    for (const runId of await triggers.fire(changed(item))) await finish(runId);
    expect(steps.calendar.calls).toEqual([
      expect.objectContaining({ title: "Viewing: Bright 2-room", start: at, durationMinutes: 45, location: "Center", description: url }),
    ]);
    expect((await listings())[url]).toMatchObject({ status: "viewing", viewing_at: at, agent: "Mia" });

    for (const viewing of [
      { ...item, viewing_at: new Date(Date.now() - 3_600_000).toISOString() },
      { ...item, viewing_at: undefined },
    ]) {
      for (const runId of await triggers.fire(changed(viewing))) await finish(runId);
    }
    expect(steps.calendar.calls).toHaveLength(1);
  });

  it("Compare favorites: those I'm after, cheapest first, with what I look for, on Telegram; with none, nothing to compare", async () => {
    await search();
    const compare = await saved("compare_favorites");
    const add = (n: number, stage: string, price: number) =>
      row("listing", `https://listings.example/a/${n}`, stage, { url: `https://listings.example/a/${n}`, title: `Flat ${n}`, price });
    await add(1, "favorite", 1200);
    await add(2, "viewing", 950);
    await add(3, "new", 800);
    await add(4, "rejected", 700);
    await finish(await runner.start(compare, { trigger: "manual", triggerData: {} }));
    const context = steps.generate.calls[0].context as { favorites: { title: string }[]; lookingFor: { name: string }[] };
    expect(context.favorites.map((f) => f.title)).toEqual(["Flat 2", "Flat 1"]);
    expect(context.lookingFor.map((s) => s.name)).toEqual(["Center"]);
    expect(steps.telegram.calls.map((c) => c.text)).toEqual(["Your favorites, compared:\n\nThe text."]);

    for (const n of [1, 2])
      await updateRows(db.client, { where: { appId, key: `https://listings.example/a/${n}` }, data: { stage: "new" } });
    await finish(await runner.start(compare, { trigger: "manual", triggerData: {} }));
    // With none, nothing compared, nothing sent.
    expect(steps.generate.calls).toHaveLength(1);
    expect(steps.telegram.calls).toHaveLength(1);
  });
});
