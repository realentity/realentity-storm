import { apps as appResources, createPrismaConnection, pipelines as pipelineResources, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle, StormLookupError, type AppDetailView, type PipelineDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp, inItsApp } from "./support/in-app";

const app = (name: string) => ({
  title: name,
  icon: "book",
  types: { book: { key: "url", titleField: "title", fields: { url: { type: "url", required: true }, title: { type: "text", required: true } } } },
});
const feed = (name: string, appName?: string) => ({
  title: name,
  ...(appName ? { app: acronymFromTitle(appName)! } : {}),
  policy: { allowedDomains: ["books.example.org"] },
  steps: [
    { id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } },
    ...(appName ? [{ id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "book" } }] : []),
  ],
});

// M74-T2a (everything by id): Apps and pipelines get an acronym when they are made, never changed after; a pipeline
// holds the App its current version is in; their resolvers name one by signature, and find one by a title exactly one has.
describe("acronyms of Apps and pipelines, and their resolvers (M74)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const newApp = async (name: string) => {
    const made = (await agent.post("/api/apps").send({ source: JSON.stringify(app(name)) }).expect(201)).body as AppDetailView;
    const row = await db.client.app.findUniqueOrThrow({ where: { appId: made.appId } });
    userId = row.userId;
    return row;
  };
  const newPipeline = async (definition: object) => {
    const made = (await agent.post("/api/pipelines").send(inApp(JSON.stringify(definition))).expect(201)).body as PipelineDetailView;
    return db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: made.pipelineId } });
  };

  it("an App's acronym is made from its name, free among the user's Apps, and kept when it is renamed", async () => {
    const reading = await newApp("Reading list");
    const other = await newApp("Reading-list");
    expect([reading.acronym, other.acronym]).toEqual(["reading_list", "reading_list_2"]);

    await agent.put(`/api/apps/${reading.appId}`).send({ source: JSON.stringify(app("Reading log")) }).expect(200);
    expect(await db.client.app.findUniqueOrThrow({ where: { appId: reading.appId } })).toMatchObject({ name: "Reading log", acronym: "reading_list" });
  });

  it("a pipeline's acronym is made from its name (transliterated), free among all the user's pipelines; it holds its App, kept by each save", async () => {
    const reading = await newApp("Reading list");
    const films = await newApp("Films");
    const inApp = await newPipeline(feed("Book feed", "Reading list"));
    const alone = await newPipeline(feed("book-feed"));
    const bills = await newPipeline(feed("Сметки за ток"));
    expect(inApp).toMatchObject({ acronym: "book_feed", appId: reading.appId });
    // M77-T3c1: in a small App of its own.
    expect(alone.acronym).toBe("book_feed_2");
    expect(alone.appId).not.toBeNull();
    expect(alone.appId).not.toBe(reading.appId);
    expect(bills.acronym).toBe("smetki_za_tok");

    // Saved into another App (asked first, M72-T10): it holds that one now; renamed, its acronym stays.
    const moved = { ...feed("Film feed", "Films"), steps: [{ id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } }] };
    await agent
      .post(`/api/pipelines/${inApp.pipelineId}/versions`)
      .send(inItsApp(inApp, JSON.stringify(moved), { bindings: { app: films.appId } }))
      .expect(201);
    expect(await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: inApp.pipelineId } })).toMatchObject({
      name: "Film feed",
      acronym: "book_feed",
      appId: films.appId,
    });
    // M77-T3c1: out of any App, refused: it stays where it is.
    await agent
      .post(`/api/pipelines/${inApp.pipelineId}/versions`)
      .send(inItsApp(inApp, JSON.stringify({ ...moved, app: undefined }), { bindings: { app: null } }))
      .expect(400);
    expect(await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: inApp.pipelineId } })).toMatchObject({ appId: films.appId });
  });

  it("an App deleted: its pipelines' App is none, in the database too", async () => {
    const reading = await newApp("Reading list");
    const pipeline = await newPipeline(feed("Book feed", "Reading list"));
    await db.client.app.delete({ where: { appId: reading.appId } });
    expect(await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: pipeline.pipelineId } })).toMatchObject({ appId: null });
  });

  it("acronyms are unique in their scope, by the database too", async () => {
    const reading = await newApp("Reading list");
    await expect(db.client.app.create({ data: { userId, name: "Another", acronym: "reading_list" } })).rejects.toThrow();
    const pipeline = await newPipeline(feed("Book feed", "Reading list"));
    // In the same App, or among those of no App: taken. In another App, or of another user: free.
    await expect(db.client.pipeline.create({ data: { userId, name: "Twin", acronym: pipeline.acronym, appId: reading.appId } })).rejects.toThrow();
    await db.client.pipeline.create({ data: { userId, name: "Lone", acronym: "lone" } });
    await expect(db.client.pipeline.create({ data: { userId, name: "Lone twin", acronym: "lone" } })).rejects.toThrow();
    const films = await newApp("Films");
    await db.client.pipeline.create({ data: { userId, name: "Twin", acronym: pipeline.acronym, appId: films.appId } });
  });

  describe("the resolvers", () => {
    it("get an App by its id or its acronym, only the user's; find one by its title", async () => {
      const reading = await newApp("Reading list");
      const owner = { userId };
      expect(await appResources.get(db.client, owner, { kind: "app", id: reading.appId })).toMatchObject({ id: reading.appId, acronym: "reading_list", title: "Reading list" });
      expect(await appResources.get(db.client, owner, { kind: "app", acronym: "reading_list", scope: owner })).toMatchObject({ id: reading.appId });
      expect(await appResources.find(db.client, owner, { kind: "app", title: "reading LIST", scope: owner })).toMatchObject({ id: reading.appId });

      const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
      const theirs = { userId: other.userId };
      // Another user's id, acronym or title: none.
      await expect(appResources.get(db.client, theirs, { kind: "app", id: reading.appId })).rejects.toThrow(StormLookupError);
      await expect(appResources.get(db.client, owner, { kind: "app", acronym: "reading_list", scope: theirs })).rejects.toThrow("No app \"reading_list\"");
      await expect(appResources.find(db.client, owner, { kind: "app", title: "Reading list", scope: theirs })).rejects.toThrow(StormLookupError);
      await expect(appResources.get(db.client, owner, { kind: "app", acronym: "films", scope: owner })).rejects.toThrow("No app \"films\"");
      await db.client.user.delete({ where: { userId: other.userId } });
    });

    it("get a pipeline in its scope: its App's, or those of no App; a title that two have is no pick", async () => {
      const reading = await newApp("Reading list");
      const owner = { userId };
      const inApp = await newPipeline(feed("Book feed", "Reading list"));
      // M77-T3c1: none is saved so any more; one left from before is still in its scope.
      const alone = await db.client.pipeline.create({ data: { userId, name: "Releases", acronym: "releases" } });
      expect(await pipelineResources.get(db.client, owner, { kind: "pipeline", acronym: inApp.acronym, scope: { appId: reading.appId } })).toMatchObject({ id: inApp.pipelineId });
      expect(await pipelineResources.get(db.client, owner, { kind: "pipeline", acronym: alone.acronym, scope: { userId, appId: null } })).toMatchObject({ id: alone.pipelineId });
      // The other scope's: none.
      await expect(pipelineResources.get(db.client, owner, { kind: "pipeline", acronym: inApp.acronym, scope: { userId, appId: null } })).rejects.toThrow(StormLookupError);
      await expect(pipelineResources.get(db.client, owner, { kind: "pipeline", acronym: alone.acronym, scope: { appId: reading.appId } })).rejects.toThrow(StormLookupError);

      // By id: only the user's.
      expect(await pipelineResources.get(db.client, owner, { kind: "pipeline", id: inApp.pipelineId })).toMatchObject({ acronym: inApp.acronym });
      const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
      await expect(pipelineResources.get(db.client, { userId: other.userId }, { kind: "pipeline", id: inApp.pipelineId })).rejects.toThrow(StormLookupError);
      await db.client.user.delete({ where: { userId: other.userId } });

      // Two drafts (never saved) with one title: a title finds neither.
      await db.client.pipeline.create({ data: { userId, name: "Draft", acronym: "draft" } });
      await db.client.pipeline.create({ data: { userId, name: "Draft", acronym: "draft_2" } });
      await expect(pipelineResources.find(db.client, owner, { kind: "pipeline", title: "Draft", scope: { userId, appId: null } })).rejects.toThrow('More than one pipeline titled "Draft": "draft", "draft_2"');
      expect(await pipelineResources.find(db.client, owner, { kind: "pipeline", title: "releases", scope: { userId, appId: null } })).toMatchObject({ id: alone.pipelineId });
    });

    it("a new one's acronym is free: made from the title, _2 when taken", async () => {
      await newApp("Reading list");
      expect(await appResources.freeAcronym(db.client, { userId }, "Reading list")).toBe("reading_list_2");
      expect(await appResources.freeAcronym(db.client, { userId }, "Книги")).toBe("knigi");
      expect(await appResources.freeAcronym(db.client, { userId }, "—")).toBe("app");
      await newPipeline(feed("Book feed"));
      expect(await pipelineResources.freeAcronym(db.client, { userId }, "Book feed")).toBe("book_feed_2");
      expect(acronymFromTitle("Book feed")).toBe("book_feed");
    });
  });
});
