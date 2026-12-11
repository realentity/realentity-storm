import { createPrismaConnection, lockAppAlone, lockPipeline, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle, type AppDetailView, type CompilePipelineResponse, type PipelineDetailView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import { ConflictException } from "@nestjs/common";
import type request from "supertest";
import { savingApp, savingApps } from "../src/apps/app-lock";
import { type SavePointPipeline } from "../src/apps/save-points";
import { PrismaService } from "../src/database/prisma.service";
import { holding, waiting } from "./support/holding";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

const YEAR = "      year: { type: number }\n";
const MORE = `${YEAR}      author: { type: text }\n`;
const appSource = (name: string, fields = YEAR) => `title: ${name}
types:
  book:
    key: title
    fields:
      title: { type: text, required: true }
${fields}`;
const pipelineSource = (name: string, app: string | null, text = "First", type = "book") => `title: ${name}
${app ? `app: ${acronymFromTitle(app)}\n` : ""}steps:
${app ? `  - id: read\n    type: data.read\n    with: { type: ${type} }\n` : ""}  - id: tell
    type: notify.telegram
    with: { text: "${text}" }
`;

// M72-T7: which versions of an App and its pipelines belong together, after each save
describe("save points", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;
  let appId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(async () => {
    appId = await newApp("Books");
  });

  afterEach(async () => {
    await db.client.appDraft.deleteMany();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  /** Sent now: supertest sends a request only once it is waited for. */
  const sent = (call: request.Test): Promise<request.Response> => call.then((response) => response);
  const newApp = async (name: string) => ((await agent.post("/api/apps").send({ source: appSource(name) }).expect(201)).body as AppDetailView).appId;
  const newPipeline = async (name: string, app: string | null) =>
    ((await agent.post("/api/pipelines").send(inApp(pipelineSource(name, app))).expect(201)).body as PipelineDetailView).pipelineId;
  /** `app`: its App as chosen, by id (M72-T10: moved only when the user says so). */
  const addVersion = (pipelineId: string, source: string, app?: string | null) =>
    agent.post(`/api/pipelines/${pipelineId}/versions`).send({ source, ...(app !== undefined ? { bindings: { app } } : {}) });
  const saveApp = (source: string) => agent.put(`/api/apps/${appId}`).send({ source });
  const dryRun = (source: string, pipelineId?: string) => agent.post("/api/pipelines/dry-run").send({ source, ...(pipelineId ? { pipelineId } : {}) });
  const definitionOf = async (source: string) => {
    const { result } = (await agent.post("/api/pipelines/compile").send({ source }).expect(200)).body as CompilePipelineResponse;
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    return result.definition;
  };

  /** Each save point as the App's version and its pipelines' ("Feed 2"), in order: each version it names is there. */
  const points = async (of = appId) => {
    const rows = await db.client.appSavePoint.findMany({ where: { appId: of }, orderBy: { number: "asc" }, include: { appVersion: true } });
    expect(rows.map((r) => r.number)).toEqual(rows.map((_, i) => i + 1));
    const told: string[] = [];
    for (const { appVersion, pipelines } of rows) {
      expect(appVersion.appId).toBe(of);
      const named: string[] = [];
      for (const { pipelineId, pipelineVersionId, name } of pipelines as unknown as SavePointPipeline[]) {
        const version = await db.client.pipelineVersion.findUnique({ where: { pipelineVersionId } });
        if (version) expect([version.pipelineId, version.savedAt !== null]).toEqual([pipelineId, true]);
        named.push(`${name} ${version?.version ?? "deleted"}`);
      }
      told.push([appVersion.version, ...named].join(", "));
    }
    return told;
  };
  /** As an App saved before there were save points. */
  const asBefore = () => db.client.appSavePoint.deleteMany();

  it("each save of the App or a pipeline of it adds one; what isn't a save doesn't", async () => {
    expect(await points()).toEqual(["1"]);
    const feed = await newPipeline("Feed", "Books");
    await newPipeline("Alone", null);
    await addVersion(feed, pipelineSource("Feed", "Books", "Second")).expect(201);
    await saveApp(appSource("Books", MORE)).expect(200);
    await addVersion(feed, pipelineSource("News", "Books", "Second")).expect(201);
    await addVersion(feed, pipelineSource("News", "Books", "Second")).expect(422);
    await saveApp(appSource("Library", MORE)).expect(200);
    const all = ["1", "1, Feed 1", "1, Feed 2", "2, Feed 2", "2, News 3", "3, News 3"];
    expect(await points()).toEqual(all);

    // M74-T2c1: the App renamed "Library" keeps its acronym, books.
    await dryRun(pipelineSource("News", "Books", "Third"), feed).expect(202);
    await agent.delete(`/api/pipelines/${feed}/draft`).expect(204);
    await agent.patch(`/api/pipelines/${feed}`).send({ essential: true }).expect(200);
    await saveApp(appSource("Library", MORE)).expect(422);
    await db.client.run.deleteMany();
    await agent.delete(`/api/pipelines/${feed}`).expect(204);
    // Deleted with its versions, and still named.
    expect(await points()).toEqual(["1", "1, Feed deleted", "1, Feed deleted", "2, Feed deleted", "2, News deleted", "3, News deleted"]);
    await agent.delete(`/api/apps/${appId}`).expect(204);
    expect(await db.client.appSavePoint.count({ where: { appId } })).toBe(0);
  });

  it("the draft that was dry-run is in it once it is saved, not before", async () => {
    const feed = await newPipeline("Feed", "Books");
    const second = pipelineSource("Feed", "Books", "Second");
    await dryRun(second, feed).expect(202);
    await saveApp(appSource("Books", MORE)).expect(200);
    await addVersion(feed, second).expect(201);
    expect(await points()).toEqual(["1", "1, Feed 1", "2, Feed 1", "2, Feed 2"]);
  });

  it("an import adds one, with all it saved: a new App's too, and one saved before there were any has two", async () => {
    const file = (text: string) => [appSource("Films", text === "First" ? "" : YEAR), pipelineSource("One", "Films", text), pipelineSource("Two", "Films", text)].join("---\n");
    await agent.post("/api/bundles").send({ text: file("First") }).expect(201);
    const films = (await db.client.app.findFirstOrThrow({ where: { name: "Films" } })).appId;
    expect(await points(films)).toEqual(["1, One 1, Two 1"]);
    await agent.post("/api/bundles").send({ text: file("Second"), mode: "update" }).expect(201);
    expect(await points(films)).toEqual(["1, One 1, Two 1", "2, One 2, Two 2"]);
    await asBefore();
    await agent.post("/api/bundles").send({ text: file("Second").replaceAll("Second", "Third"), mode: "update" }).expect(201);
    expect(await points(films)).toEqual(["2, One 2, Two 2", "2, One 3, Two 3"]);
  });

  it("Save all adds one, with the App, the pipelines it changed, its new ones and the others", async () => {
    await newPipeline("Feed", "Books");
    await newPipeline("Same", "Books");
    const { currentVersionId } = await db.client.app.findUniqueOrThrow({ where: { appId } });
    const feedBase = (await db.client.pipeline.findFirstOrThrow({ where: { name: "Feed" } })).currentVersionId;
    const pipelines = [
      { definition: await definitionOf(pipelineSource("Feed", "Books", "Second")), baseVersionId: feedBase },
      { definition: await definitionOf(pipelineSource("New", "Books")), baseVersionId: null },
    ] as unknown as Prisma.InputJsonValue;
    const source = appSource("Books", MORE);
    const draft = await db.client.appDraft.create({
      data: { userId, appId, name: "Books", baseVersionId: currentVersionId, versions: { create: { version: 1, source, pipelines, summary: "More" } } },
    });
    const before = await points();
    await agent.post(`/api/app-drafts/${draft.appDraftId}/save`).send({}).expect(201);
    expect(await points()).toEqual([...before, "2, Feed 2, New 1, Same 1"]);
  });

  it("an App saved before there were any first gets one of its versions as they were, once; a refused save leaves none", async () => {
    const feed = await newPipeline("Feed", "Books");
    await newPipeline("Same", "Books");
    await asBefore();
    await addVersion(feed, pipelineSource("Feed", "Books")).expect(422);
    await saveApp(appSource("Books")).expect(422);
    expect(await points()).toEqual([]);
    await addVersion(feed, pipelineSource("Feed", "Books", "Second")).expect(201);
    await addVersion(feed, pipelineSource("Feed", "Books", "Third")).expect(201);
    expect(await points()).toEqual(["1, Feed 1, Same 1", "1, Feed 2, Same 1", "1, Feed 3, Same 1"]);

    await asBefore();
    await saveApp(appSource("Books", MORE)).expect(200);
    expect(await points()).toEqual(["1, Feed 3, Same 1", "2, Feed 3, Same 1"]);

    await asBefore();
    await newPipeline("New", "Books");
    expect(await points()).toEqual(["2, Feed 3, Same 1", "2, Feed 3, New 1, Same 1"]);
  });

  it("a pipeline that moves to another App adds one to each App; out of any, it is refused (M77)", async () => {
    const films = await newApp("Films");
    const feed = await newPipeline("Feed", "Books");
    await addVersion(feed, pipelineSource("Feed", "Films"), films).expect(201);
    expect(await points()).toEqual(["1", "1, Feed 1", "1"]);
    expect(await points(films)).toEqual(["1", "1, Feed 2"]);
    await addVersion(feed, pipelineSource("Feed", null), null).expect(400);
    expect(await points()).toEqual(["1", "1, Feed 1", "1"]);
    expect(await points(films)).toEqual(["1", "1, Feed 2"]);

    // Both as they were before the move, for Apps saved before there were any.
    await addVersion(feed, pipelineSource("Feed", "Books"), appId).expect(201);
    await asBefore();
    await addVersion(feed, pipelineSource("Feed", "Films"), films).expect(201);
    expect(await points()).toEqual(["1, Feed 3", "1"]);
    expect(await points(films)).toEqual(["1", "1, Feed 4"]);
  });

  it("two pipelines of an App saved at once are both in the last one; one of another App doesn't wait", async () => {
    await newApp("Films");
    const feed = await newPipeline("Feed", "Books");
    const news = await newPipeline("News", "Books");
    const alone = await newPipeline("Alone", "Films");
    const save = await holding(db.client, (tx) => lockAppAlone(tx, appId, 5_000));
    const saves = [
      sent(addVersion(feed, pipelineSource("Feed", "Books", "Second"))),
      sent(addVersion(news, pipelineSource("News", "Books", "Second"))),
      sent(agent.post("/api/pipelines").send(inApp(pipelineSource("New", "Books")))),
    ];
    await waiting(db.client, 3);
    await addVersion(alone, pipelineSource("Alone", "Films", "Second")).expect(201);
    await save.letGo();
    expect((await Promise.all(saves)).map((r) => r.status)).toEqual([201, 201, 201]);
    const all = await points();
    expect(all).toHaveLength(6);
    expect(all.at(-1)).toBe("1, Feed 2, New 1, News 2");
  });

  it("a pipeline that waits for a save of its App is compiled against the new version", async () => {
    const feed = await newPipeline("Feed", "Books");
    const save = await holding(db.client, async (tx) => {
      await lockAppAlone(tx, appId, 5_000);
      const source = appSource("Books").replace("  book:", "  film:");
      const version = await tx.appVersion.create({ data: { appId, version: 2, definition: {}, source } });
      await tx.app.update({ where: { appId }, data: { currentVersionId: version.appVersionId } });
    });
    const saves = [
      sent(addVersion(feed, pipelineSource("Feed", "Books", "Second"))),
      sent(agent.post("/api/pipelines").send(inApp(pipelineSource("New", "Books")))),
    ];
    await waiting(db.client, 2);
    await save.letGo();
    for (const { status, text } of await Promise.all(saves)) {
      expect(status).toBe(400);
      expect(text).toContain('has no type \\"book\\"');
    }
    expect(await db.client.pipelineVersion.count()).toBe(1);
  });

  it("of two saves of a pipeline at once, in this App or another, the second is refused", async () => {
    await newApp("Films");
    for (const [name, app] of [["Feed", "Books"], ["Alone", "Films"]] as const) {
      const pipelineId = await newPipeline(name, app);
      const save = await holding(db.client, (tx) => lockPipeline(tx, userId, pipelineId, 5_000));
      const saves = ["Second", "Third"].map((text) => sent(addVersion(pipelineId, pipelineSource(name, app, text))));
      await waiting(db.client, 2);
      await save.letGo();
      expect((await Promise.all(saves)).map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await db.client.pipelineVersion.count({ where: { pipelineId } })).toBe(2);
    }
    expect(await points()).toEqual(["1", "1, Feed 1", "1, Feed 2"]);
  });

  describe("a draft saved meanwhile", () => {
    /** In the middle of the save of the pipeline's draft, as its next version. */
    const savingDraft = (pipelineId: string) =>
      holding(db.client, async (tx) => {
        await lockPipeline(tx, userId, pipelineId, 5_000);
        const draft = await tx.pipelineVersion.findFirstOrThrow({ where: { pipelineId, savedAt: null } });
        await tx.pipelineVersion.update({ where: { pipelineVersionId: draft.pipelineVersionId }, data: { savedAt: new Date() } });
        await tx.pipeline.update({ where: { pipelineId }, data: { currentVersionId: draft.pipelineVersionId } });
      });
    const versions = (pipelineId: string) => db.client.pipelineVersion.findMany({ where: { pipelineId }, orderBy: { version: "asc" } });

    it("isn't replaced by a dry run's", async () => {
      const feed = await newPipeline("Feed", "Books");
      await dryRun(pipelineSource("Feed", "Books", "Second"), feed).expect(202);
      const save = await savingDraft(feed);
      const run = sent(dryRun(pipelineSource("Feed", "Books", "Third"), feed));
      await waiting(db.client);
      await save.letGo();
      expect((await run).status).toBe(202);
      expect((await versions(feed)).map((v) => [v.version, v.savedAt !== null])).toEqual([[1, true], [2, true], [3, false]]);
    });

    it("isn't discarded, nor is its pipeline that had no other version", async () => {
      const { pipeline } = (await dryRun(pipelineSource("Feed", "Books")).expect(202)).body as { pipeline: PipelineDetailView };
      const save = await savingDraft(pipeline.pipelineId);
      const discard = sent(agent.delete(`/api/pipelines/${pipeline.pipelineId}/draft`));
      await waiting(db.client);
      await save.letGo();
      expect((await discard).status).toBe(204);
      expect((await versions(pipeline.pipelineId)).map((v) => [v.version, v.savedAt !== null])).toEqual([[1, true]]);
    });
  });

  it("a save whose save point fails keeps nothing", async () => {
    const feed = await newPipeline("Feed", "Books");
    const before = await points();
    const prisma = api.app.get(PrismaService);
    const beforeCommit = prisma.beforeCommit.bind(prisma);
    const failing = jest.spyOn(prisma, "beforeCommit").mockImplementation((key) => beforeCommit(key, () => Promise.reject(new Error("The connection is gone"))));
    try {
      await addVersion(feed, pipelineSource("Feed", "Books", "Second")).expect(500);
      await saveApp(appSource("Books", MORE)).expect(500);
      await agent.post("/api/apps").send({ source: appSource("Films") }).expect(500);
    } finally {
      failing.mockRestore();
    }
    expect(await points()).toEqual(before);
    expect([await db.client.app.count({ where: { kind: "USER" } }), await db.client.appVersion.count(), await db.client.pipelineVersion.count()]).toEqual([1, 1, 1]);
  });

  it("several Apps are taken in one order; of two that still wait for each other, one is told to try again and keeps nothing", async () => {
    const films = await newApp("Films");
    const prisma = api.app.get(PrismaService);
    const order: string[] = [];
    const both = (name: string, appIds: string[]) =>
      savingApps(prisma, userId, appIds, async () => {
        order.push(name);
        await new Promise((resolve) => setTimeout(resolve, 100));
        order.push(name);
      });
    await Promise.all([both("first", [appId, films]), both("second", [films, appId])]);
    expect([order[0], order[2]]).toEqual([order[1], order[3]]);

    // As imports of pipelines in several Apps may: each has one App, then asks for the other's.
    let arrived = 0;
    let bothHere!: () => void;
    const here = new Promise<void>((resolve) => (bothHere = resolve));
    const crossed = (first: string, second: string) =>
      savingApp(prisma, userId, first, async () => {
        await prisma.client.app.update({ where: { appId: first }, data: { pinned: true } });
        if (++arrived === 2) bothHere();
        await here;
        await savingApp(prisma, userId, second, () => Promise.resolve());
      });
    const results = await Promise.allSettled([crossed(appId, films), crossed(films, appId)]);
    const refused = results.filter((r) => r.status === "rejected").map((r) => r.reason as unknown);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toBeInstanceOf(ConflictException);
    expect((refused[0] as Error).message).toMatch(/Nothing was saved: try again/);
    expect(await db.client.app.count({ where: { pinned: true } })).toBe(1);
  });
});
