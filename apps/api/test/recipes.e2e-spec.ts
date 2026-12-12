import { createPrismaConnection, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { type RecipeDetailView, type RecipeSummaryView, type TeachStartedView } from "@realentity/storm-shared";
import type request from "supertest";
import { parse as parseYaml } from "yaml";
import { createTestApp, type TestApp } from "./support/test-app";

const RECIPE = `
url: https://dev.bg/company/jobs/{category}/
params: { category: { description: "a dev.bg category, e.g. net" } }
item: .job-list-item
fields:
  url: { selector: a.overlay-link, attr: href, required: true }
  title: { selector: .job-title, required: true }
  company: { selector: .company-name }
next: { kind: page, url: "https://dev.bg/company/jobs/{category}/?_paged={page}" }
`;

// M9-T3, T7 (the api's part): recipes and starting teach mode
describe("recipes", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    await db.client.recipe.deleteMany();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    // M77-T3c1: the small Apps its pipelines were saved in.
    await db.client.app.deleteMany({ where: { kind: "USER" } });
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  it("M9-T3: imports a recipe as the next version, checked like a taught one, and lists its health", async () => {
    await agent.post("/api/recipes").send({ acronym: "dev_bg_search", title: "dev.bg jobs", source: RECIPE }).expect(201);
    const second = (await agent.post("/api/recipes").send({ acronym: "dev_bg_search", source: RECIPE.replace("{page}", "{page}&x=1") }).expect(201))
      .body as RecipeDetailView;
    expect(second).toMatchObject({ acronym: "dev_bg_search", title: "dev.bg jobs", site: "dev.bg" });
    expect(second.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(second.versions[0]).toMatchObject({ taughtInRunId: null, brokenAt: null });

    // Paging off its site, not a recipe at all, a bad acronym, neither an acronym nor a title.
    const offSite = await agent
      .post("/api/recipes")
      .send({ acronym: "dev_bg_search", source: RECIPE.replace("https://dev.bg/company/jobs/{category}/?", "https://evil.example/company/jobs/{category}/?") })
      .expect(400);
    expect((offSite.body as { message: string }).message).toContain("is not on dev.bg");
    await agent.post("/api/recipes").send({ acronym: "dev_bg_search", source: "item: 3" }).expect(400);
    // A pipeline pasted here by mistake says where it belongs.
    const pipeline = await agent
      .post("/api/recipes")
      .send({ acronym: "dev_bg_search", source: "title: Daily .NET jobs\nsteps:\n  - id: search\n    type: browser.extract\n" })
      .expect(400);
    expect((pipeline.body as { message: string }).message).toMatch(/^This is a pipeline \(it has steps\): paste it on Pipelines → New pipeline/);
    await agent.post("/api/recipes").send({ acronym: "dev.bg/search", source: RECIPE }).expect(400);
    await agent.post("/api/recipes").send({ source: RECIPE }).expect(400);

    await db.client.recipeVersion.updateMany({ where: { version: 2 }, data: { brokenAt: new Date(), brokenReason: '".job-list-item" matched nothing' } });
    const recipes = (await agent.get("/api/recipes").expect(200)).body as RecipeSummaryView[];
    expect(recipes).toEqual([
      expect.objectContaining({
        acronym: "dev_bg_search",
        title: "dev.bg jobs",
        site: "dev.bg",
        version: 2,
        brokenReason: '".job-list-item" matched nothing',
      }),
    ]);
    expect(((await agent.get("/api/recipes/dev_bg_search").expect(200)).body as RecipeDetailView).versions).toHaveLength(2);
    await agent.get("/api/recipes/other").expect(404);
  });

  it("M11-T3: the agent's fix for a broken recipe is the user's to approve (the next version) or discard", async () => {
    await agent.post("/api/recipes").send({ acronym: "dev_bg_search", source: RECIPE }).expect(201);
    await agent.post("/api/recipes/dev_bg_search/fix").expect(400);
    const fixed = parseYaml(RECIPE.replace("{page}", "{page}&fixed=1")) as Prisma.InputJsonValue;
    const propose = (version: number, proposed: Prisma.InputJsonValue) =>
      db.client.recipeVersion.updateMany({ where: { version }, data: { brokenAt: new Date(), brokenReason: "matched nothing", proposed, proposedAt: new Date() } });

    await propose(1, fixed);
    expect(((await agent.get("/api/recipes").expect(200)).body as RecipeSummaryView[])[0].proposedAt).toEqual(expect.any(String));
    const detail = (await agent.post("/api/recipes/dev_bg_search/fix").expect(200)).body as RecipeDetailView;
    expect(detail.versions.map((v) => [v.version, v.proposed])).toEqual([
      [2, null],
      [1, null],
    ]);
    expect(detail.versions[0].recipe).toMatchObject(fixed as object);

    // Discarded: no new version. A proposal that isn't a valid recipe is never saved.
    await propose(2, { url: "https://evil.example/" });
    await agent.post("/api/recipes/dev_bg_search/fix").expect(400);
    expect(((await agent.delete("/api/recipes/dev_bg_search/fix").expect(200)).body as RecipeDetailView).versions.map((v) => v.proposed)).toEqual([null, null]);
  });

  it("M9-T2: teach mode is a headed run of the recipe's Teach pipeline, reused next time", async () => {
    const body = { acronym: "dev_bg_search", title: "dev.bg jobs", url: "https://dev.bg/company/jobs/net/", params: { category: "net" } };
    const first = (await agent.post("/api/recipes/teach").send(body).expect(201)).body as TeachStartedView;
    const run = await db.client.run.findUniqueOrThrow({ where: { runId: first.runId }, include: { pipelineVersion: { include: { pipeline: true } } } });
    expect(run).toMatchObject({ headed: true, status: "QUEUED", trigger: "manual" });
    expect(run.pipelineVersion.pipeline.name).toBe("Teach dev_bg_search");
    // M77-T2: in Site recipes, one of Storm's own Apps.
    const siteRecipes = await db.client.app.findFirstOrThrow({ where: { systemKey: "site_recipes" } });
    expect([run.pipelineVersion.pipeline.appId, run.pipelineVersion.definition]).toEqual([siteRecipes.appId, expect.objectContaining({ app: "site_recipes" })]);
    expect(run.pipelineVersion.definition).toMatchObject({
      steps: [{ id: "teach", type: "browser.teach", with: { recipe: "dev_bg_search", title: "dev.bg jobs", url: body.url, params: { category: "net" } } }],
    });

    // The same again: the same pipeline and version; other inputs: its next version.
    const again = (await agent.post("/api/recipes/teach").send(body).expect(201)).body as TeachStartedView;
    expect(again.pipelineId).toBe(first.pipelineId);
    await agent.post("/api/recipes/teach").send({ ...body, hint: "skip the promoted cards" }).expect(201);
    expect(await db.client.pipelineVersion.count({ where: { pipelineId: first.pipelineId } })).toBe(2);
    expect(await db.client.pipeline.count()).toBe(1);

    await agent.post("/api/recipes/teach").send({ ...body, acronym: "not a name" }).expect(400);
    await agent.post("/api/recipes/teach").send({ ...body, url: "javascript:alert(1)" }).expect(400);
  });

  it("Try is a dry run of the recipe's Try pipeline: browser.extract with its params, reused next time", async () => {
    await agent.post("/api/recipes/dev_bg_search/try").send({}).expect(404);
    await agent.post("/api/recipes").send({ acronym: "dev_bg_search", source: RECIPE }).expect(201);

    const first = (await agent.post("/api/recipes/dev_bg_search/try").send({ params: { category: "net" } }).expect(201)).body as TeachStartedView;
    const run = await db.client.run.findUniqueOrThrow({ where: { runId: first.runId }, include: { pipelineVersion: { include: { pipeline: true } } } });
    expect(run).toMatchObject({ dryRun: true, headed: false, status: "QUEUED" });
    expect(run.pipelineVersion.pipeline.name).toBe("Try dev_bg_search");
    const siteRecipes = await db.client.app.findFirstOrThrow({ where: { systemKey: "site_recipes" } });
    expect(run.pipelineVersion.pipeline.appId).toBe(siteRecipes.appId);
    expect(run.pipelineVersion.definition).toMatchObject({
      steps: [{ id: "read", type: "browser.extract", with: { recipes: ["dev_bg_search"], params: { category: "net" }, maxItems: 50 } }],
    });

    const again = (await agent.post("/api/recipes/dev_bg_search/try").send({ params: { category: "java" }, maxItems: 10 }).expect(201)).body as TeachStartedView;
    expect(again.pipelineId).toBe(first.pipelineId);
    expect(await db.client.pipelineVersion.count({ where: { pipelineId: first.pipelineId } })).toBe(2);

    // With a detail section, the first items' own pages too.
    await agent
      .post("/api/recipes")
      .send({ acronym: "dev_bg_search", source: `${RECIPE}\ndetail: { fields: { description: { selector: .job-description } } }\n` })
      .expect(201);
    const detailed = (await agent.post("/api/recipes/dev_bg_search/try").send({ params: { category: "net" } }).expect(201)).body as TeachStartedView;
    const definition = (await db.client.run.findUniqueOrThrow({ where: { runId: detailed.runId }, include: { pipelineVersion: true } })).pipelineVersion.definition;
    expect(definition).toMatchObject({
      steps: [{ id: "read" }, { id: "details", type: "browser.details", with: { recipe: "dev_bg_search", items: "{{read.items}}", maxItems: 5 } }],
    });

    await agent.post("/api/recipes/dev_bg_search/try").send({ maxItems: 1000 }).expect(400);
    await agent.post("/api/recipes/dev_bg_search/try").send({ params: { "bad name": "x" } }).expect(400);
  });
});
