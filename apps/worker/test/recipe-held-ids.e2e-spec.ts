import { createPrismaConnection, StormRemadeError, type PrismaConnection } from "@realentity/storm-db";
import { type ModelRouter, type LlmClient } from "@realentity/storm-llm";
import { defaultCatalog, type Recipe } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { type BrowserDependencies } from "../src/steps/browser-steps";
import { BrowserDetailsStep, BrowserExtractStep, latestRecipe } from "../src/steps/recipe-steps";
import { BrowserTeachStep } from "../src/steps/teach-step";
import { createVersion } from "./support/test-steps";

const BOARD: Recipe = {
  url: "https://jobs.example/search?q={query}",
  params: { query: {} },
  item: "article.job",
  fields: { url: { selector: "a", attr: "href", required: true } },
  key: "url",
  maxPages: 1,
  delayMs: 500,
};

const SEARCH = `title: Jobs
steps:
  - id: search
    type: browser.extract
    with: { recipes: [jobs_search], params: { query: net } }
`;

// M74-T6c2: the recipe steps take the recipes their version holds by id (a recipe removed and made again since stops them:
// the version names another one now); a version that holds none names them by acronym. A recipe reads only the site
// stored on it, fixed when it was made. Nothing here opens a browser: the steps stop before (the pool refuses), and
// what they asked the session store for says which site they would have opened.
describe("the recipe steps take the recipes their version holds by id", () => {
  let db: PrismaConnection;
  let userId: string;
  /** The sites a step loaded a session for: the one it would open. */
  const sites: string[] = [];
  const deps = (): BrowserDependencies =>
    ({
      prisma: db.client,
      pool: { lease: () => Promise.reject(new Error("no browser here")) },
      sessions: {
        load: (_userId: string, site: string) => {
          sites.push(site);
          return Promise.resolve(undefined);
        },
      },
    }) as unknown as BrowserDependencies;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.recipe.deleteMany();
    sites.length = 0;
  });

  afterAll(async () => {
    await db.close();
  });

  const context = (recipeIds?: Record<string, string>): StepContext => ({
    runId: randomUUID(),
    userId,
    pipelineId: randomUUID(),
    stepId: "s",
    stepKey: "s",
    itemIndex: null,
    dryRun: false,
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
    ...(recipeIds ? { recipeIds } : {}),
  });
  const saveRecipe = async (owner: string, acronym: string, site: string, steps: Recipe = BOARD) => {
    const recipe = await db.client.recipe.create({ data: { userId: owner, acronym, title: acronym, site } });
    await db.client.recipeVersion.create({ data: { recipeId: recipe.recipeId, userId: owner, version: 1, steps } });
    return recipe;
  };

  it("takes the recipe its version holds, and reads its stored site", async () => {
    const held = await saveRecipe(userId, "jobs_search", "jobs.example");
    expect((await latestRecipe(db.client, context({ jobs_search: held.recipeId }), "jobs_search")).identity.recipeId).toBe(held.recipeId);
    const extract = new BrowserExtractStep(deps());
    await expect(extract.execute({ recipes: ["jobs_search"], params: {}, maxItems: 10, fallback: false, timeoutSeconds: 5 }, context({ jobs_search: held.recipeId }))).rejects.toThrow(
      "no browser here",
    );
    expect(sites).toEqual(["jobs.example"]);
  });

  it("a recipe removed and made again since stops the run: its version names another one", async () => {
    const runner = new PipelineRunner(db.client, defaultCatalog(), new ExecutorRegistry([new BrowserExtractStep(deps())]));
    const held = await saveRecipe(userId, "jobs_search", "jobs.example");
    const versionId = await createVersion(db.client, userId, SEARCH);
    await db.client.recipe.delete({ where: { recipeId: held.recipeId } });
    await saveRecipe(userId, "jobs_search", "jobs.example");
    const runId = await runner.start(versionId, { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("FAILED");
    expect((await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "search" } })).error).toBe(
      'The recipe "jobs_search" was removed and made again after this version of the pipeline was saved: save the pipeline again',
    );
    await expect(latestRecipe(db.client, context({ jobs_search: held.recipeId }), "jobs_search")).rejects.toThrow(StormRemadeError);
    expect(sites).toEqual([]);
  });

  it("one removed with none in its place says so; browser.details too", async () => {
    const held = await saveRecipe(userId, "jobs_search", "jobs.example");
    await db.client.recipe.delete({ where: { recipeId: held.recipeId } });
    const details = new BrowserDetailsStep(deps());
    await expect(details.execute({ recipe: "jobs_search", items: [], maxItems: 5, timeoutSeconds: 5 }, context({ jobs_search: held.recipeId }))).rejects.toThrow(
      'There is no recipe "jobs_search" any more: teach it or import it on the Recipes page, then save the pipeline again',
    );
  });

  it("a version that holds none takes the user's recipe of that acronym; none of the user's (another user's is none) stops it", async () => {
    const mine = await saveRecipe(userId, "jobs_search", "jobs.example");
    expect((await latestRecipe(db.client, context(), "jobs_search")).identity.recipeId).toBe(mine.recipeId);
    await expect(latestRecipe(db.client, context(), "board")).rejects.toThrow('There is no recipe "board" yet: teach it or import it on the Recipes page');
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      await saveRecipe(other.userId, "board", "board.example");
      await expect(latestRecipe(db.client, context(), "board")).rejects.toThrow('There is no recipe "board" yet');
    } finally {
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });

  it("a recipe never leaves its stored site: a version whose address is elsewhere is refused before anything opens", async () => {
    // The site is the recipe's, not its version's: a version on another host doesn't move it.
    await saveRecipe(userId, "jobs_search", "jobs.example", { ...BOARD, url: "https://evil.example/search?q={query}" });
    const extract = new BrowserExtractStep(deps());
    await expect(extract.execute({ recipes: ["jobs_search"], params: {}, maxItems: 10, fallback: false, timeoutSeconds: 5 }, context())).rejects.toThrow(
      "Recipe jobs_search v1 is not valid: https://evil.example/search?q={query} is not on jobs.example",
    );
    expect(sites).toEqual([]);
  });

  it("teach mode keeps an existing recipe on its site: an address elsewhere is refused before anything opens", async () => {
    await saveRecipe(userId, "jobs_search", "jobs.example");
    const teach = new BrowserTeachStep(deps(), {} as LlmClient, {} as ModelRouter);
    await expect(
      teach.execute({ recipe: "jobs_search", url: "https://evil.example/search?q=net", params: { query: "net" }, fields: ["url"] }, context()),
    ).rejects.toThrow("https://evil.example/search?q=net is not on jobs.example: the recipe jobs_search reads jobs.example only");
    expect(sites).toEqual([]);
    expect(await db.client.recipe.count()).toBe(1);
  });
});
