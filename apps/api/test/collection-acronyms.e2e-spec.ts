import { exampleYaml } from "@realentity/storm-shared/example-files";
import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import {
  type AppDetailView,
  type AppEntityView,
  type AppImportResult,
  type AppListView,
  type CompiledDefinition,
  type CompilePipelineResponse,
  type PipelineDetailView,
} from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import type request from "supertest";
import { collectionOf } from "./support/collections";
import { createTestApp, type TestApp } from "./support/test-app";
import { saveItem } from "./support/type-ids";
import { inApp, inItsApp } from "./support/in-app";

const TABLES_APP = exampleYaml("apps/tables.yaml");
const RELEASES_APP = exampleYaml("apps/releases.yaml");

const WATCH = (collection: string) => `title: Watch
steps:
  - id: fresh
    type: data.dedupe
    with: { from: [{ id: a }], key: id, againstCollection: ${collection} }
  - id: save
    type: data.save
    with: { items: "{{fresh.items}}", collection: ${collection}, key: id }
  - id: history
    type: data.history
    with: { items: [{ id: a, n: 1 }], collection: counts, key: id, value: n }
`;

// M74-T6d2: a collection has an id, an acronym (how pipelines and an App's pages name it) and a title (made from its
// acronym by the run that makes it). A save holds the ones there are by id; one not made yet is fine. What reads one
// that isn't there (an App's history charts, the imports it offers) sees nothing, and makes none.
describe("collections by acronym", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.client.collection.deleteMany();
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const held = async (pipelineId: string) => {
    const { currentVersionId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: currentVersionId! } });
    return (version.definition as unknown as CompiledDefinition).refs?.collections;
  };

  it("a save holds the collections there are by id; one not made yet is no warning, held by none, and none is made", async () => {
    const counts = await collectionOf(db.client, userId, "counts");
    const compiled = (await agent.post("/api/pipelines/compile").send({ source: WATCH("follow_ups") }).expect(200)).body as CompilePipelineResponse;
    expect(compiled.result.ok && compiled.result.warnings).toEqual([]);
    const saved = (await agent.post("/api/pipelines").send(inApp(WATCH("follow_ups"))).expect(201)).body as PipelineDetailView;
    expect(await held(saved.pipelineId)).toEqual({ counts });
    expect((await db.client.collection.findMany({ where: { userId } })).map((c) => c.acronym)).toEqual(["counts"]);
    // Made since: the next save holds it too.
    const followUps = await collectionOf(db.client, userId, "follow_ups");
    await agent.post(`/api/pipelines/${saved.pipelineId}/versions`).send(inItsApp(saved, `${WATCH("follow_ups")}description: Saved again\n`)).expect(201);
    expect(await held(saved.pipelineId)).toEqual({ counts, follow_ups: followUps });
  });

  it("names a collection by an acronym only: a pipeline's, an App page's and an import's", async () => {
    const compiled = (await agent.post("/api/pipelines/compile").send({ source: WATCH("follow-ups") }).expect(200)).body as CompilePipelineResponse;
    expect(compiled.result.ok).toBe(false);
    expect(!compiled.result.ok && compiled.result.errors.map((e) => e.path)).toEqual(["steps[0].with.againstCollection", "steps[1].with.collection"]);
    const refused = await agent.post("/api/apps").send({ source: TABLES_APP.replaceAll("table_rows", "table-rows") }).expect(400);
    expect(JSON.stringify(refused.body)).toContain("snake_case");
    const app = (await agent.post("/api/apps").send({ source: RELEASES_APP }).expect(201)).body as AppDetailView;
    await agent.post(`/api/apps/${app.appId}/import`).send({ from: "collection", collection: "my-releases", type: "release" }).expect(400);
  });

  it("an App's history charts read the collection of their acronym; one not made yet draws nothing and is not made", async () => {
    const app = (await agent.post("/api/apps").send({ source: TABLES_APP }).expect(201)).body as AppDetailView;
    await saveItem(db.client, app.appId, "table", { key: "orders", value: { name: "orders", rows: 120 } });
    const list = async () => ((await agent.get(`/api/apps/${app.appId}/pages/table`).expect(200)).body as AppListView).chart;
    const entity = async () => ((await agent.get(`/api/apps/${app.appId}/pages/table/orders`).expect(200)).body as AppEntityView).history;
    expect(await list()).toEqual({ series: [], more: 0 });
    expect(await entity()).toEqual([]);
    expect(await db.client.collection.count()).toBe(0);

    const rows = await collectionOf(db.client, userId, "table_rows");
    const other = await collectionOf(db.client, userId, "table_rows_2");
    await db.client.dataPoint.createMany({
      data: [
        { userId, collectionId: rows, key: "orders", value: 100, at: new Date(Date.UTC(2026, 10, 1, 0)) },
        { userId, collectionId: rows, key: "orders", value: 120, at: new Date(Date.UTC(2026, 10, 1, 1)) },
        { userId, collectionId: other, key: "orders", value: 7, at: new Date(Date.UTC(2026, 10, 1, 2)) },
      ],
    });
    expect((await list())?.series.map((s) => [s.key, s.points.map((p) => p.value)])).toEqual([["orders", [100, 120]]]);
    expect((await entity())?.map((p) => p.value)).toEqual([100, 120]);
  });

  it("an App offers the collections with rows by acronym, shown by title; one not made yet can't be moved", async () => {
    const app = (await agent.post("/api/apps").send({ source: RELEASES_APP }).expect(201)).body as AppDetailView;
    expect(app.imports).toEqual([]);
    await agent.post(`/api/apps/${app.appId}/import`).send({ from: "collection", collection: "github_releases", type: "release" }).expect(409);
    expect(await db.client.collection.count()).toBe(0);

    const releases = await collectionOf(db.client, userId, "github_releases");
    await collectionOf(db.client, userId, "empty_list");
    await db.client.dataRecord.create({ data: { userId, collectionId: releases, key: "v1", value: { id: "v1", title: "v1.0.0", published: "2026-11-01T10:00:00Z" } } });
    const offered = ((await agent.get(`/api/apps/${app.appId}`).expect(200)).body as AppDetailView).imports;
    expect(offered).toEqual([{ from: "collection", collection: "github_releases", label: 'the "Github releases" collection', count: 1 }]);
    const moved = (await agent.post(`/api/apps/${app.appId}/import`).send({ from: "collection", collection: "github_releases", type: "release" }).expect(201)).body as AppImportResult;
    expect(moved).toEqual({ moved: 1, skipped: 0 });
  });
});
