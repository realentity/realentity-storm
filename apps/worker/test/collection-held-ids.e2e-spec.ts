import { createPrismaConnection, StormRemadeError, type PrismaConnection } from "@realentity/storm-db";
import { defaultCatalog } from "@realentity/storm-steps";
import { randomUUID } from "node:crypto";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { namedCollection } from "../src/steps/data-steps";
import { HistoryStep } from "../src/steps/history-step";
import { createVersion } from "./support/test-steps";

const WATCH = `title: Watch
steps:
  - id: save
    type: data.history
    with: { items: [{ url: "https://shop.test/a", price: 1 }], collection: prices, key: url, value: price }
`;

// M74-T6d2: data.history takes the collection its version holds by id (one removed and made again since stops it: the
// version names another one now); a version that holds none, or one saved before the collection was made, names it by
// acronym. The first run that writes into a collection makes it; a dry run never does. (M77-T4: data.save's and
// data.dedupe's collections are retired.)
describe("data.history takes the collection its version holds by id", () => {
  let db: PrismaConnection;
  let userId: string;

  // Its own user: the counts and the clean-up are of its collections only, whatever other files left in the database.
  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.create({ data: { email: `held-ids-${randomUUID()}@storm.test` } })).userId;
  });

  afterEach(async () => {
    await db.client.run.deleteMany({ where: { userId } });
    await db.client.pipeline.deleteMany({ where: { userId } });
    await db.client.collection.deleteMany({ where: { userId } });
  });

  afterAll(async () => {
    await db.client.user.delete({ where: { userId } });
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
  const history = (acronym: string, ctx: StepContext, items: object[] = [{ url: "https://shop.test/a", price: 5 }]) =>
    new HistoryStep(db.client).execute({ items, collection: acronym, key: "url", value: "price", keep: 60 }, ctx) as Promise<{ recorded: number }>;
  const points = (collectionId: string) => db.client.dataPoint.count({ where: { collectionId } });
  const collections = () => db.client.collection.count({ where: { userId } });

  it("takes the collection its version holds", async () => {
    const held = await make(userId, "prices");
    const ids = { prices: held.collectionId };
    expect((await namedCollection(db.client, context(ids), "prices"))?.collectionId).toBe(held.collectionId);
    expect(await history("prices", context(ids))).toMatchObject({ recorded: 1 });
    expect(await points(held.collectionId)).toBe(1);
    expect(await collections()).toBe(1);
  });

  it("a collection removed and made again since stops the run: its version names another one", async () => {
    const runner = new PipelineRunner(db.client, defaultCatalog(), new ExecutorRegistry([new HistoryStep(db.client)]));
    const held = await make(userId, "prices");
    const versionId = await createVersion(db.client, userId, WATCH);
    await db.client.collection.delete({ where: { collectionId: held.collectionId } });
    const again = await make(userId, "prices");
    const runId = await runner.start(versionId, { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("FAILED");
    expect((await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "save" } })).error).toBe(
      'The collection "prices" was removed and made again after this version of the pipeline was saved: save the pipeline again',
    );
    expect(await points(again.collectionId)).toBe(0);
    await expect(history("prices", context({ prices: held.collectionId }))).rejects.toThrow(StormRemadeError);
  });

  it("one removed with none in its place says so, and makes none", async () => {
    const held = await make(userId, "prices");
    await db.client.collection.delete({ where: { collectionId: held.collectionId } });
    await expect(history("prices", context({ prices: held.collectionId }))).rejects.toThrow('There is no collection "prices" any more: save the pipeline again');
    expect(await collections()).toBe(0);
  });

  it("a version that holds none takes the user's collection of that acronym; another user's is none", async () => {
    const mine = await make(userId, "prices");
    await history("prices", context());
    expect(await points(mine.collectionId)).toBe(1);
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      const theirs = await make(other.userId, "listing_prices");
      await history("listing_prices", context());
      const made = await db.client.collection.findUniqueOrThrow({ where: { userId_acronym: { userId, acronym: "listing_prices" } } });
      expect(made.collectionId).not.toBe(theirs.collectionId);
      expect(await points(theirs.collectionId)).toBe(0);
    } finally {
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });

  it("the first write makes the collection, titled from its acronym", async () => {
    await history("bill_amounts", context());
    const made = await db.client.collection.findMany({ where: { userId }, include: { _count: { select: { points: true } } } });
    expect(made.map((c) => [c.acronym, c.title, c._count.points])).toEqual([["bill_amounts", "Bill amounts", 1]]);
  });

  it("a dry run makes none, nor a write of nothing", async () => {
    expect(await history("bill_amounts", context(undefined, true))).toMatchObject({ recorded: 1 });
    expect(await history("bill_amounts", context(), [])).toMatchObject({ recorded: 0 });
    expect(await collections()).toBe(0);
  });
});
