import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import {
  type CompiledDefinition,
  type CompilePipelineResponse,
  type PipelineDetailView,
  type RecipeDetailView,
  type RecipeSummaryView,
  type TeachStartedView,
} from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

const RECIPE = (url = "https://jobs.example/search?q={query}") => `
url: "${url}"
params: { query: { description: what to search } }
item: article.job
fields:
  url: { selector: a, attr: href, required: true }
  title: { selector: a, required: true }
`;

const READ = (recipes: string, details: string) => `title: Read jobs
trigger: manual
steps:
  - id: search
    type: browser.extract
    with: { recipes: [${recipes}], params: { query: net } }
  - id: more
    type: browser.details
    with: { recipe: ${details}, items: "{{search.items}}" }
`;

// M74-T6c2: a recipe has an id, an acronym (how pipelines name it) and a title; its site is fixed when it is made, from
// the host of its list's address; the Recipes endpoints address it by acronym; a saved version holds it by id.
describe("recipes by acronym", () => {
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
    // M77-T3c1: the small Apps its pipelines were saved in.
    await db.client.app.deleteMany({ where: { kind: "USER" } });
    await db.client.recipe.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const held = async (pipelineId: string) => {
    const { currentVersionId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: currentVersionId! } });
    return (version.definition as unknown as CompiledDefinition).refs?.recipes;
  };
  const message = (response: request.Response) => (response.body as { message: string }).message;

  it("an import without an acronym gets one made from its title, free among the user's; its site is its address's host", async () => {
    const first = (await agent.post("/api/recipes").send({ title: "Jobs search", source: RECIPE("https://www.Jobs.example/search?q={query}") }).expect(201))
      .body as RecipeDetailView;
    expect(first).toMatchObject({ acronym: "jobs_search", title: "Jobs search", site: "jobs.example" });
    expect(first.versions.map((v) => v.version)).toEqual([1]);
    // The same title again: another recipe, its acronym made free.
    const second = (await agent.post("/api/recipes").send({ title: "Jobs search", source: RECIPE("https://other.example/jobs?q={query}") }).expect(201))
      .body as RecipeDetailView;
    expect(second).toMatchObject({ acronym: "jobs_search_2", site: "other.example" });
    // An acronym asked for that is new: a new recipe of it, titled from it when no title is given.
    const asked = (await agent.post("/api/recipes").send({ acronym: "board", source: RECIPE() }).expect(201)).body as RecipeDetailView;
    expect(asked).toMatchObject({ acronym: "board", title: "Board", site: "jobs.example" });
    expect(((await agent.get("/api/recipes").expect(200)).body as RecipeSummaryView[]).map((r) => r.acronym)).toEqual(["board", "jobs_search", "jobs_search_2"]);

    // A host with a placeholder tells no site.
    const placeholder = await agent.post("/api/recipes").send({ title: "Cities", source: RECIPE("https://{city}.example/search?q={query}") }).expect(400);
    expect(message(placeholder)).toContain("its site can't be told");
  });

  it("a recipe's site never changes: another site's list under its acronym is refused (409), by import and by teach", async () => {
    await agent.post("/api/recipes").send({ acronym: "jobs_search", title: "Jobs", source: RECIPE() }).expect(201);
    const imported = await agent.post("/api/recipes").send({ acronym: "jobs_search", source: RECIPE("https://evil.example/search?q={query}") }).expect(409);
    expect(message(imported)).toBe(
      "The recipe jobs_search reads jobs.example, not evil.example: a recipe's site never changes; give another acronym for a recipe of evil.example",
    );
    const taught = await agent.post("/api/recipes/teach").send({ acronym: "jobs_search", url: "https://evil.example/search?q=net", params: { query: "net" } }).expect(409);
    expect(message(taught)).toContain("The recipe jobs_search reads jobs.example, not evil.example");
    expect((await db.client.recipe.findFirstOrThrow({ where: { userId, acronym: "jobs_search" } })).site).toBe("jobs.example");
    expect(await db.client.recipeVersion.count()).toBe(1);

    // Its own site: the next version; the title stays.
    const next = (await agent.post("/api/recipes").send({ acronym: "jobs_search", title: "Ignored", source: RECIPE("https://jobs.example/find?q={query}") }).expect(201))
      .body as RecipeDetailView;
    expect(next).toMatchObject({ title: "Jobs", site: "jobs.example" });
    expect(next.versions.map((v) => v.version)).toEqual([2, 1]);
  });

  it("teach without an acronym: the step makes the recipe its title names, free among the user's", async () => {
    await agent.post("/api/recipes").send({ acronym: "jobs_search", source: RECIPE() }).expect(201);
    const started = (await agent.post("/api/recipes/teach").send({ title: "Jobs search", url: "https://other.example/jobs?q=net", params: { query: "net" } }).expect(201))
      .body as TeachStartedView;
    const run = await db.client.run.findUniqueOrThrow({ where: { runId: started.runId }, include: { pipelineVersion: { include: { pipeline: true } } } });
    expect(run.pipelineVersion.pipeline.name).toBe("Teach jobs_search_2");
    expect(run.pipelineVersion.definition).toMatchObject({
      steps: [{ type: "browser.teach", with: { recipe: "jobs_search_2", title: "Jobs search", url: "https://other.example/jobs?q=net" } }],
    });
    // Neither an acronym nor a title; an address with no host.
    await agent.post("/api/recipes/teach").send({ url: "https://jobs.example/", params: {} }).expect(400);
  });

  it("the endpoints address a recipe by its acronym; another user's of that acronym is none", async () => {
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      const theirs = await db.client.recipe.create({ data: { userId: other.userId, acronym: "theirs", title: "Theirs", site: "jobs.example" } });
      await db.client.recipeVersion.create({ data: { recipeId: theirs.recipeId, userId: other.userId, version: 1, steps: {} } });
      await agent.get("/api/recipes/theirs").expect(404);
      await agent.post("/api/recipes/theirs/try").send({}).expect(404);
      await agent.post("/api/recipes/theirs/fix").expect(404);
      await agent.delete("/api/recipes/theirs/fix").expect(404);

      await agent.post("/api/recipes").send({ acronym: "jobs_search", title: "Jobs", source: RECIPE() }).expect(201);
      expect(((await agent.get("/api/recipes/jobs_search").expect(200)).body as RecipeDetailView).acronym).toBe("jobs_search");
      const tried = (await agent.post("/api/recipes/jobs_search/try").send({ params: { query: "net" } }).expect(201)).body as TeachStartedView;
      expect(await held(tried.pipelineId)).toEqual({ jobs_search: (await db.client.recipe.findFirstOrThrow({ where: { userId, acronym: "jobs_search" } })).recipeId });
    } finally {
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });

  it("a saved version holds the recipes it names by id", async () => {
    const jobs = await db.client.recipe.create({ data: { userId, acronym: "jobs_search", title: "Jobs", site: "jobs.example" } });
    const board = await db.client.recipe.create({ data: { userId, acronym: "board", title: "Board", site: "board.example" } });
    const saved = (await agent.post("/api/pipelines").send(inApp(READ("jobs_search, board", "board"))).expect(201)).body as PipelineDetailView;
    expect(await held(saved.pipelineId)).toEqual({ jobs_search: jobs.recipeId, board: board.recipeId });
  });

  it("one the user hasn't got yet is a warning, held by none; another user's of that acronym isn't the user's", async () => {
    const jobs = await db.client.recipe.create({ data: { userId, acronym: "jobs_search", title: "Jobs", site: "jobs.example" } });
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      await db.client.recipe.create({ data: { userId: other.userId, acronym: "board", title: "Board", site: "board.example" } });
      const compiled = (await agent.post("/api/pipelines/compile").send({ source: READ("jobs_search, board", "nope") }).expect(200)).body as CompilePipelineResponse;
      expect(compiled.result.ok && compiled.result.warnings).toEqual([
        { path: "steps[0].with.recipes[1]", message: 'You have no recipe "board" yet: teach it or import it on the Recipes page before a run uses it' },
        { path: "steps[1].with.recipe", message: 'You have no recipe "nope" yet: teach it or import it on the Recipes page before a run uses it' },
      ]);
      const saved = (await agent.post("/api/pipelines").send(inApp(READ("jobs_search, board", "nope"))).expect(201)).body as PipelineDetailView;
      expect(await held(saved.pipelineId)).toEqual({ jobs_search: jobs.recipeId });
    } finally {
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });
});
