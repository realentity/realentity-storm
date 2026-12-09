import { createPrismaConnection, StormRemadeError, type PrismaConnection } from "@realentity/storm-db";
import { defaultCatalog } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { DedupeStep, namedCollection, SaveStep } from "../src/steps/data-steps";
import { HistoryStep } from "../src/steps/history-step";
import { createVersion } from "./support/test-steps";

const WATCH = `title: Watch
steps:
  - id: save
    type: data.save
    with: { items: [{ url: "https://shop.test/a", price: 1 }], collection: prices, key: url }
`;

// M74-T6d2: the data steps take the collections their version holds by id (one removed and made again since stops them:
// the version names another one now); a version that holds none, or one saved before the collection was made, names
// them by acronym. The first run that writes into a collection makes it; a dry run and a reader never do.
describe("the data steps take the collections their version holds by id", () => {
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.collection.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  const context = (collectionIds?: Record<string, string>, dryRun = false): StepContext => ({
    runId: randomUUID(),
    userId,
    pipelineId: randomUUID(),
    stepId: "s",
    stepKey: "s",
    itemIndex: null,
    dryRun,
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
    ...(collectionIds ? { collectionIds } : {}),
  });
  const make = (owner: string, acronym: string) => db.client.collection.create({ data: { userId: owner, acronym, title: acronym } });
  const save = (acronym: string, ctx: StepContext, items: object[] = [{ url: "https://shop.test/a", price: 1 }]) =>
    new SaveStep(db.client).execute({ items, collection: acronym, key: "url", complete: false }, ctx) as Promise<{ created: number }>;
  const history = (acronym: string, ctx: StepContext) =>
    new HistoryStep(db.client).execute({ items: [{ url: "https://shop.test/a", price: 5 }], collection: acronym, key: "url", value: "price", keep: 60 }, ctx) as Promise<{
      recorded: number;
    }>;
  const dedupe = (acronym: string, ctx: StepContext) =>
    new DedupeStep(db.client).execute({ from: [{ url: "https://shop.test/a" }, { url: "https://shop.test/b" }], key: "url", againstCollection: acronym }, ctx) as Promise<{
      items: { url: string }[];
    }>;

  it("takes the collection its version holds: data.save, data.history and data.dedupe", async () => {
    const held = await make(userId, "prices");
    const ids = { prices: held.collectionId };
    expect((await namedCollection(db.client, context(ids), "prices"))?.collectionId).toBe(held.collectionId);
    expect(await save("prices", context(ids))).toMatchObject({ created: 1 });
    expect(await history("prices", context(ids))).toMatchObject({ recorded: 1 });
    expect((await dedupe("prices", context(ids))).items).toEqual([{ url: "https://shop.test/b" }]);
    expect(await db.client.dataRecord.count({ where: { collectionId: held.collectionId } })).toBe(1);
    expect(await db.client.dataPoint.count({ where: { collectionId: held.collectionId } })).toBe(1);
    expect(await db.client.collection.count()).toBe(1);
  });

  it("a collection removed and made again since stops the run: its version names another one", async () => {
    const runner = new PipelineRunner(db.client, defaultCatalog(), new ExecutorRegistry([new SaveStep(db.client)]));
    const held = await make(userId, "prices");
    const versionId = await createVersion(db.client, userId, WATCH);
    await db.client.collection.delete({ where: { collectionId: held.collectionId } });
    const again = await make(userId, "prices");
    const runId = await runner.start(versionId, { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("FAILED");
    expect((await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "save" } })).error).toBe(
      'The collection "prices" was removed and made again after this version of the pipeline was saved: save the pipeline again',
    );
    expect(await db.client.dataRecord.count({ where: { collectionId: again.collectionId } })).toBe(0);
    for (const step of [() => history("prices", context({ prices: held.collectionId })), () => dedupe("prices", context({ prices: held.collectionId }))]) {
      await expect(step()).rejects.toThrow(StormRemadeError);
    }
  });

  it("one removed with none in its place says so, to a writer and a reader, and makes none", async () => {
    const held = await make(userId, "prices");
    await db.client.collection.delete({ where: { collectionId: held.collectionId } });
    const gone = 'There is no collection "prices" any more: save the pipeline again';
    await expect(save("prices", context({ prices: held.collectionId }))).rejects.toThrow(gone);
    await expect(history("prices", context({ prices: held.collectionId }))).rejects.toThrow(gone);
    await expect(dedupe("prices", context({ prices: held.collectionId }))).rejects.toThrow(gone);
    expect(await db.client.collection.count()).toBe(0);
  });

  it("a version that holds none takes the user's collection of that acronym; another user's is none", async () => {
    const mine = await make(userId, "prices");
    await save("prices", context());
    expect(await db.client.dataRecord.count({ where: { collectionId: mine.collectionId } })).toBe(1);
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      const theirs = await make(other.userId, "listing_prices");
      await db.client.dataRecord.create({ data: { userId: other.userId, collectionId: theirs.collectionId, key: "https://shop.test/a", value: {} } });
      expect((await dedupe("listing_prices", context())).items).toHaveLength(2);
      await save("listing_prices", context());
      const made = await db.client.collection.findUniqueOrThrow({ where: { userId_acronym: { userId, acronym: "listing_prices" } } });
      expect(made.collectionId).not.toBe(theirs.collectionId);
      expect(await db.client.dataRecord.count({ where: { collectionId: theirs.collectionId } })).toBe(1);
    } finally {
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });

  it("the first write makes the collection, titled from its acronym: data.save's and data.history's", async () => {
    await save("listing_prices", context());
    await history("bill_amounts", context());
    const made = await db.client.collection.findMany({ where: { userId }, orderBy: { acronym: "asc" }, include: { _count: { select: { records: true, points: true } } } });
    expect(made.map((c) => [c.acronym, c.title, c._count.records, c._count.points])).toEqual([
      ["bill_amounts", "Bill amounts", 0, 1],
      ["listing_prices", "Listing prices", 1, 0],
    ]);
  });

  it("a dry run makes none, nor a write of nothing, and a reader of a missing one sees nothing and makes none", async () => {
    expect(await save("listing_prices", context(undefined, true))).toMatchObject({ created: 1 });
    expect(await history("bill_amounts", context(undefined, true))).toMatchObject({ recorded: 1 });
    expect(await save("listing_prices", context(), [])).toMatchObject({ created: 0 });
    expect((await dedupe("follow_ups", context())).items).toHaveLength(2);
    expect(await db.client.collection.count()).toBe(0);
  });
});
