import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type CompilePipelineResponse, type PipelineDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp, inItsApp } from "./support/in-app";

const app = (title: string, acronym?: string) => ({
  title,
  ...(acronym ? { acronym } : {}),
  icon: "book",
  types: {
    book: { key: "url", titleField: "title", fields: { url: { type: "url", required: true }, title: { type: "text", required: true } } },
  },
});
const feed = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  ...extra,
  policy: { allowedDomains: ["books.example.org"] },
  steps: [{ id: "feed", type: "http.fetch", with: { url: "https://books.example.org/new.atom" } }],
});

// M74-T2c1 (everything by id): Apps and pipelines are written with `title:` and an `acronym:`, their key in text,
// proposed from the title when left out and written into what is saved; it never changes. Titles may repeat now.
describe("titles and acronyms of Apps and pipelines (M74)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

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

  const newApp = async (definition: object) =>
    (
      await agent
        .post("/api/apps")
        .send({ source: JSON.stringify(definition) })
        .expect(201)
    ).body as AppDetailView;
  const newPipeline = async (definition: object) =>
    (
      await agent
        .post("/api/pipelines")
        .send(inApp(JSON.stringify(definition)))
        .expect(201)
    ).body as PipelineDetailView;

  describe("an App", () => {
    it("keeps the acronym its text asks for; without one, gets one made from its title, written into its saved text", async () => {
      const asked = await newApp(app("Reading list", "my_books"));
      expect(asked).toMatchObject({ name: "Reading list", acronym: "my_books" });
      const made = await newApp(app("Книги за четене"));
      expect(made.acronym).toBe("knigi_za_chetene");
      const shown = (await agent.get(`/api/apps/${made.appId}`).expect(200)).body as AppDetailView;
      expect(shown.source).toMatch(/acronym\W+knigi_za_chetene/);
      expect(shown.definition).toMatchObject({ title: "Книги за четене", acronym: "knigi_za_chetene" });
    });

    it("an acronym that is taken is refused (409), nothing made", async () => {
      await newApp(app("Reading list"));
      const refused = await agent
        .post("/api/apps")
        .send({ source: JSON.stringify(app("Other", "reading_list")) })
        .expect(409);
      expect((refused.body as { message: string }).message).toContain('"reading_list" is taken');
      expect(await db.client.app.count({ where: { kind: "USER" } })).toBe(1);
    });

    it("a save keeps its acronym: one left out is kept, another is refused (422) and nothing is saved", async () => {
      const made = await newApp(app("Reading list"));
      const kept = (
        await agent
          .put(`/api/apps/${made.appId}`)
          .send({ source: JSON.stringify(app("Reading log")) })
          .expect(200)
      ).body as AppDetailView;
      expect(kept).toMatchObject({ name: "Reading log", acronym: "reading_list" });
      expect(kept.source).toContain("reading_list");
      const refused = await agent
        .put(`/api/apps/${made.appId}`)
        .send({ source: JSON.stringify(app("Reading log 2", "books")) })
        .expect(422);
      expect(JSON.stringify(refused.body)).toContain('this one\'s is \\"reading_list\\"');
      expect(await db.client.app.findUniqueOrThrow({ where: { appId: made.appId } })).toMatchObject({
        name: "Reading log",
        acronym: "reading_list",
      });
      // The check says the same.
      const checked = await agent
        .post("/api/apps/check")
        .send({ source: JSON.stringify(app("Reading log", "books")), appId: made.appId })
        .expect(201);
      expect(checked.body).toMatchObject({ ok: false, errors: [{ path: "acronym" }] });
    });

    it("two Apps may share a title", async () => {
      const one = await newApp(app("Books"));
      const two = await newApp(app("Books"));
      expect([one.acronym, two.acronym]).toEqual(["books", "books_2"]);
    });
  });

  describe("a pipeline", () => {
    it("keeps the acronym its text asks for; without one, gets one from its title, in its definition", async () => {
      const asked = await newPipeline(feed("Book feed", { acronym: "new_books" }));
      expect(asked.current!.definition).toMatchObject({ title: "Book feed", acronym: "new_books" });
      const made = await newPipeline(feed("Book feed"));
      expect(made.current!.definition).toMatchObject({ title: "Book feed", acronym: "book_feed" });
      expect(await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: made.pipelineId } })).toMatchObject({
        name: "Book feed",
        acronym: "book_feed",
      });
    });

    it("an acronym that is taken is refused (409), nothing made", async () => {
      await newPipeline(feed("Book feed"));
      const refused = await agent
        .post("/api/pipelines")
        .send(inApp(JSON.stringify(feed("Other", { acronym: "book_feed" }))))
        .expect(409);
      expect((refused.body as { message: string }).message).toContain('"book_feed" is taken');
      expect(await db.client.pipeline.count()).toBe(1);
    });

    it("a save keeps its acronym: one left out is kept, another is refused (422) and nothing is saved", async () => {
      const made = await newPipeline(feed("Book feed"));
      const kept = (
        await agent
          .post(`/api/pipelines/${made.pipelineId}/versions`)
          .send(inItsApp(made, JSON.stringify(feed("Books, new"))))
          .expect(201)
      ).body as PipelineDetailView;
      expect(kept.current!.definition).toMatchObject({ title: "Books, new", acronym: "book_feed" });
      await agent
        .post(`/api/pipelines/${made.pipelineId}/versions`)
        .send(inItsApp(made, JSON.stringify(feed("Books, newer", { acronym: "other" }))))
        .expect(422);
      const row = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: made.pipelineId } });
      expect(row).toMatchObject({ name: "Books, new", acronym: "book_feed" });
    });

    it("two saved pipelines may share a title", async () => {
      await newPipeline(feed("Book feed"));
      const second = await newPipeline(feed("Book feed"));
      expect(second.current!.definition.acronym).toBe("book_feed_2");
    });

    it("names its App by the App's acronym; by its title, there is no such App", async () => {
      const reading = await newApp(app("Reading list"));
      const inApp = await newPipeline(feed("Book feed", { app: "reading_list" }));
      expect(await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: inApp.pipelineId } })).toMatchObject({
        appId: reading.appId,
      });
      const byTitle = (
        await agent
          .post("/api/pipelines/compile")
          .send({ source: JSON.stringify(feed("Book feed", { app: "Reading list" })) })
          .expect(200)
      ).body as CompilePipelineResponse;
      expect(byTitle.result.ok).toBe(false);
      const missing = (
        await agent
          .post("/api/pipelines/compile")
          .send({ source: JSON.stringify(feed("Book feed", { app: "films" })) })
          .expect(200)
      ).body as CompilePipelineResponse;
      expect(missing.result).toMatchObject({
        ok: false,
        errors: [{ path: "app", message: expect.stringContaining("there is no App") as unknown }],
      });
    });
  });
});
