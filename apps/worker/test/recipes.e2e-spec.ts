import { KeyRing } from "@realentity/storm-crypto";
import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { emptyUsage, ModelRouter, type LlmClient, type StructuredRequest } from "@realentity/storm-llm";
import { JobQueue, QUEUES, type EventJob } from "@realentity/storm-queue";
import { TestEnvironment } from "@realentity/storm-testing";
import { type TelegramMessage } from "@realentity/storm-shared";
import { defaultCatalog, type CompileContext, type Recipe } from "@realentity/storm-steps";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type z } from "zod";
import { ArtifactStore } from "../src/browser/artifact-store";
import { BrowserPool } from "../src/browser/browser-pool";
import { SessionStore } from "../src/browser/session-store";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { RunControls } from "../src/runner/run-controls";
import { ExecutorRegistry } from "../src/runner/step-executor";
import { TakeoverDesk } from "../src/runner/takeovers";
import { Triggers } from "../src/runner/triggers";
import { CredentialVault } from "../src/secrets/credential-vault";
import { DedupeStep, SaveStep } from "../src/steps/data-steps";
import { BrowserDetailsStep, BrowserExtractStep } from "../src/steps/recipe-steps";
import { BrowserAgentStep } from "../src/steps/agent-steps";
import { RecipeFallback } from "../src/steps/recipe-fallback";
import { BrowserTeachStep, RecipeWriter } from "../src/steps/teach-step";
import { JOBS, startFixtureSites, type FixtureSites } from "./support/fixture-sites";
import { click, ScriptedChat } from "./support/scripted-chat";
import { createVersion } from "./support/test-steps";
import { appWithTypes, readRows } from "./support/type-ids";

jest.setTimeout(60_000);

/** Answers the teach step with the proposals given, in order; records the prompts. */
class ScriptedLlm implements LlmClient {
  prompts: string[] = [];
  /** Each call's cached start of the prompt (the page, in teach mode). */
  cached: (string | undefined)[] = [];
  constructor(private readonly answers: unknown[]) {}
  structured<S extends z.ZodObject>(request: StructuredRequest<S>) {
    this.prompts.push(`${request.cachedPrompt ?? ""}${request.prompt}`);
    this.cached.push(request.cachedPrompt);
    const answer = this.answers.shift();
    if (!answer) return Promise.reject(new Error("no more answers"));
    return Promise.resolve({ output: request.schema.parse(answer), usage: { ...emptyUsage(), calls: 1, costUsd: 0.02 } });
  }
}

// M9: recipes (browser.extract), job postings (data.dedupe against JobPosting, data.save) and teach mode against the
// local job board (no real site)
describe("recipes and job postings", () => {
  let db: PrismaConnection;
  let userId: string;
  let sites: FixtureSites;
  let artifactsDir: string;
  let pool: BrowserPool;
  let llm: ScriptedLlm;
  let runner: PipelineRunner;
  const notified: string[] = [];
  const emitted: EventJob[] = [];
  /** The agent of the fallback (M11-T3). */
  const chat = new ScriptedChat();

  /** The job board as recipe "jobs_search" (the port is the fixture server's). */
  const boardRecipe = (next: Recipe["next"] = { kind: "link", selector: "a.next" }): Recipe => ({
    url: sites.url("jobs", "/search?q={query}"),
    params: { query: { description: "what to search" } },
    item: "article.job",
    fields: {
      url: { selector: "a.job-title", attr: "href", required: true },
      title: { selector: "a.job-title", required: true },
      company: { selector: ".company", required: false },
      location: { selector: ".location", required: false },
    },
    key: "url",
    empty: ".no-results",
    next,
    maxPages: 5,
    delayMs: 500,
  });

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    sites = await startFixtureSites();
    artifactsDir = await mkdtemp(join(tmpdir(), "storm-artifacts-"));
    pool = new BrowserPool({ invisible: true });
    const keys = KeyRing.fromEnv(process.env);
    const vault = new CredentialVault(db.client, keys);
    const deps = {
      prisma: db.client,
      pool,
      sessions: new SessionStore(db.client, keys, vault),
      vault,
      artifacts: new ArtifactStore(artifactsDir),
      notify: (message: string | TelegramMessage) => {
        notified.push(typeof message === "string" ? message : message.text);
        return Promise.resolve();
      },
    };
    llm = new ScriptedLlm([]);
    const router = new ModelRouter(() => Promise.resolve(null));
    const scripted: LlmClient = { structured: (request) => llm.structured(request) };
    const teach = new BrowserTeachStep(deps, scripted, router);
    const fallback = new RecipeFallback(deps, new BrowserAgentStep({ ...deps, chat, router }), new RecipeWriter(scripted, router));
    const executors = new ExecutorRegistry([
      new BrowserExtractStep(deps, () => Promise.resolve(), fallback),
      new BrowserDetailsStep(deps, () => Promise.resolve()),
      new DedupeStep(db.client),
      new SaveStep(db.client),
      teach,
    ]);
    const desk = new TakeoverDesk(db.client, () => Promise.resolve(), { timeoutMs: 10_000, pollMs: 100 });
    // What the run emits for the triggers (recipe.broken), kept to look at.
    runner = new PipelineRunner(db.client, defaultCatalog(), executors, new RunControls(db.client), undefined, desk, (job) =>
      Promise.resolve(void emitted.push(job)),
    );
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany({ where: { kind: "USER" } });
    await db.client.recipe.deleteMany();
    await db.client.collection.deleteMany();
    notified.length = 0;
    emitted.length = 0;
    sites.reset();
  });

  afterAll(async () => {
    await pool.close();
    await sites.stop();
    await rm(artifactsDir, { recursive: true, force: true });
    await db.close();
  });

  /** A version of the user's recipe jobs_search, on the job board's site (made the first time). */
  const saveRecipe = async (recipe: Recipe, version = 1) => {
    const { recipeId } = await db.client.recipe.upsert({
      where: { userId_acronym: { userId, acronym: "jobs_search" } },
      create: { userId, acronym: "jobs_search", title: "Jobs", site: "jobs.localhost" },
      update: {},
    });
    return db.client.recipeVersion.create({ data: { recipeId, userId, version, steps: recipe } });
  };
  const run = async (source: string, context: CompileContext = {}) => {
    const runId = await runner.start(await createVersion(db.client, userId, source, undefined, context), { trigger: "manual" });
    return { runId, status: await runner.advance(runId) };
  };
  const output = async (runId: string, stepKey: string) =>
    (await db.client.step.findFirstOrThrow({ where: { runId, stepKey } })).output as Record<string, unknown>;
  const until = async <T>(read: () => Promise<T | null | undefined>, what: string): Promise<T> => {
    for (let i = 0; i < 200; i++) {
      const value = await read();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for ${what}`);
  };

  const SEARCH = (query = "net", timeoutSeconds = 30) => `title: Jobs
steps:
  - id: search
    type: browser.extract
    with:
      recipes: [jobs_search]
      params: { query: ${query} }
      timeoutSeconds: ${timeoutSeconds}
`;
  // M77-T4: saved into the Jobs App's type (collections are retired).
  const JOBS_APP = `title: Jobs
acronym: jobs
types:
  job:
    key: url
    fields:
      url: { type: text, required: true }
      title: { type: text }
      company: { type: text }
      location: { type: text }
      source: { type: text }
`;
  const DAILY = `${SEARCH().replace("title: Jobs\n", "title: Jobs\napp: jobs\n")}  - id: save
    type: data.save
    with: { items: "{{search.items}}", type: job }
`;

  it("M9-I1: reads every item of the list across its pages, by next link or by page number, without the ad", async () => {
    // Page numbers have no "last page" mark: the fourth, empty, page ends the list.
    for (const [version, next, opened] of [
      [1, { kind: "link", selector: "a.next" }, 3],
      [2, { kind: "page", url: sites.url("jobs", "/search?q={query}&page={page}"), start: 2 }, 4],
    ] as const) {
      const recipe = await saveRecipe(boardRecipe(next), version);
      const { runId, status } = await run(SEARCH());
      expect(status).toBe("DONE");
      const { items, pages } = await output(runId, "search");
      expect(pages).toBe(opened);
      expect(items).toEqual(
        JOBS.map((job) => ({
          url: sites.url("jobs", `/jobs/${job.id}`),
          title: job.title,
          company: job.company,
          location: job.location,
          source: "jobs_search",
        })),
      );
      expect((await db.client.recipeVersion.findUniqueOrThrow({ where: { recipeVersionId: recipe.recipeVersionId } })).lastVerifiedAt).not.toBeNull();
    }
    // Only the latest version runs.
    expect(sites.hits.filter((hit) => hit.startsWith("jobs.localhost /search"))).toHaveLength(7);
  });

  it('reads the rest of a list on the same page, by "Load more" or by scrolling, until no more come', async () => {
    const feedUrls = () => sites.hits.filter((hit) => hit.startsWith("jobs.localhost /feed"));
    for (const [version, next] of [
      [1, { kind: "more", selector: "button.load-more" }],
      [2, { kind: "scroll" }],
    ] as const) {
      sites.reset();
      await saveRecipe({ ...boardRecipe(next), url: sites.url("jobs", `/feed?q={query}&next=${next.kind}`) }, version);
      const { runId, status } = await run(SEARCH());
      expect(status).toBe("DONE");
      const { items, pages } = await output(runId, "search");
      // 12 jobs, 5 at a time: the page and two more; the button gone (or nothing more at the bottom) ends it.
      expect(pages).toBe(3);
      expect((items as { url: string }[]).map((item) => item.url)).toEqual(JOBS.map((job) => sites.url("jobs", `/jobs/${job.id}`)));
      expect(feedUrls()).toEqual(["jobs.localhost /feed", "jobs.localhost /feed/cards", "jobs.localhost /feed/cards"]);
    }

    // maxPages counts the presses too: the page and one more.
    sites.reset();
    await saveRecipe({ ...boardRecipe({ kind: "more", selector: "button.load-more" }), url: sites.url("jobs", "/feed?q={query}&next=more"), maxPages: 2 }, 3);
    const { runId } = await run(SEARCH());
    const { items, pages } = await output(runId, "search");
    expect(pages).toBe(2);
    expect(items).toHaveLength(10);
  });

  it("browser.details opens each new item's page, on the site only and up to maxItems, and adds the recipe's detail fields", async () => {
    await saveRecipe({ ...boardRecipe(), detail: { link: "url", fields: { description: { selector: ".description", required: true }, salary: { selector: ".salary", required: false } } } });
    const source = `${SEARCH()}  - id: more
    type: browser.details
    with: { recipe: jobs_search, items: "{{search.items}}", maxItems: 3 }
`;
    const { runId, status } = await run(source);
    expect(status).toBe("DONE");
    const { items, opened, found } = await output(runId, "more");
    expect({ opened, found }).toEqual({ opened: 3, found: 3 });
    const all = items as Record<string, string>[];
    expect(all).toHaveLength(JOBS.length);
    expect(all[0]).toEqual({
      url: sites.url("jobs", `/jobs/${JOBS[0].id}`),
      title: JOBS[0].title,
      company: JOBS[0].company,
      location: JOBS[0].location,
      source: "jobs_search",
      description: `Build ${JOBS[0].title.toLowerCase()} things at ${JOBS[0].company}.`,
      salary: `${JOBS[0].id * 40} EUR`,
    });
    // Past maxItems, as they were.
    expect(all[3]).not.toHaveProperty("description");
    expect(sites.hits.filter((hit) => /^jobs\.localhost \/jobs\/\d+$/.test(hit))).toEqual(JOBS.slice(0, 3).map((job) => `jobs.localhost /jobs/${job.id}`));
  });

  it("browser.details skips links off the site, and fails saying so when no page has the detail fields", async () => {
    await saveRecipe({ ...boardRecipe(), detail: { link: "url", fields: { description: { selector: ".description", required: true } } } });
    const details = (items: string) => `title: Details
steps:
  - id: more
    type: browser.details
    with: { recipe: jobs_search, items: ${items}, timeoutSeconds: 5 }
`;
    const job = sites.url("jobs", `/jobs/${JOBS[1].id}`);
    const offSite = `http://evil.localhost:${new URL(job).port}/jobs/1`;
    const first = await run(details(`[{ url: "${offSite}", title: Elsewhere }, { url: "${job}", title: Here }, { title: "No link" }]`));
    expect(first.status).toBe("DONE");
    expect(await output(first.runId, "more")).toMatchObject({ opened: 1, found: 1 });
    expect(((await output(first.runId, "more")).items as Record<string, string>[]).map((item) => item.description ?? null)).toEqual([
      null,
      `Build ${JOBS[1].title.toLowerCase()} things at ${JOBS[1].company}.`,
      null,
    ]);
    expect(sites.hits.some((hit) => hit.startsWith("evil.localhost"))).toBe(false);

    // The item pages changed: none has the fields.
    sites.redesignJobs();
    const changed = await run(details(`[{ url: "${job}" }]`));
    expect(changed.status).toBe("FAILED");
    expect((await db.client.step.findFirstOrThrow({ where: { runId: changed.runId, stepKey: "more" } })).error).toBe(
      `None of the 1 item page opened has the detail fields of jobs_search v1 (description), e.g. ${job}: the pages may have changed; edit the recipe's detail section`,
    );
    expect(await db.client.artifact.count({ where: { runId: changed.runId, kind: "screenshot" } })).toBe(1);

    // A recipe without a detail section says what to add.
    await saveRecipe(boardRecipe(), 2);
    const without = await run(details(`[{ url: "${job}" }]`));
    expect((await db.client.step.findFirstOrThrow({ where: { runId: without.runId, stepKey: "more" } })).error).toBe(
      "Recipe jobs_search v2 has no detail fields: add a detail section to it on the Recipes page",
    );
  });

  it("a search without results is an empty list, not a broken recipe", async () => {
    await saveRecipe(boardRecipe());
    const { runId, status } = await run(SEARCH("cobol"));
    expect(status).toBe("DONE");
    expect(await output(runId, "search")).toEqual({ items: [], pages: 1 });
    expect((await db.client.recipeVersion.findFirstOrThrow()).brokenAt).toBeNull();
  });

  it('M18-I2: a recipe that finds only its "no results" page for a week is told once; finding items again clears it', async () => {
    const recipe = await saveRecipe(boardRecipe());
    const quiet = () => db.client.recipeVersion.findUniqueOrThrow({ where: { recipeVersionId: recipe.recipeVersionId } });
    // Found items 6 days ago: an empty search now is still news to nobody.
    await db.client.recipeVersion.update({ where: { recipeVersionId: recipe.recipeVersionId }, data: { lastItemsAt: new Date(Date.now() - 6 * 86_400_000) } });
    expect((await run(SEARCH("cobol"))).status).toBe("DONE");
    expect(notified).toEqual([]);

    // Eight days: told once, with the day it last found something; the next empty run says nothing new.
    const last = new Date(Date.now() - 8 * 86_400_000);
    await db.client.recipeVersion.update({ where: { recipeVersionId: recipe.recipeVersionId }, data: { lastItemsAt: last } });
    for (let i = 0; i < 2; i++) expect((await run(SEARCH("cobol"))).status).toBe("DONE");
    expect(notified).toEqual([
      `Storm: recipe jobs_search has found nothing since ${last.toISOString().slice(0, 10)}: the site's "no results" page every time. ` +
        "If the site changed, teach it again on the Recipes page; if there's just nothing new, ignore this.",
    ]);
    expect(await quiet()).toMatchObject({ quietToldAt: expect.any(Date) as unknown, lastItemsAt: last, brokenAt: null });

    // Items again: no longer quiet, and a later quiet week is told again.
    expect((await run(SEARCH())).status).toBe("DONE");
    expect(await quiet()).toMatchObject({ quietToldAt: null, lastItemsAt: expect.any(Date) as unknown });
    expect((await quiet()).lastItemsAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(notified).toHaveLength(1);
  });

  it("M9-I2: a second run over the same list adds nothing new", async () => {
    await saveRecipe(boardRecipe());
    const app = await appWithTypes(db.client, userId, JOBS_APP);
    const first = await run(DAILY, { app });
    expect(first.status).toBe("DONE");
    expect(await output(first.runId, "save")).toMatchObject({ saved: 12, created: 12, changed: [], removed: [] });
    const saved = await readRows(db.client, { orderBy: { key: "asc" } });
    expect(saved).toHaveLength(12);
    expect(saved[0].value).toMatchObject({ source: "jobs_search", company: expect.any(String) as unknown });

    const second = await run(DAILY, { app });
    expect(second.status).toBe("DONE");
    expect(await output(second.runId, "save")).toMatchObject({ saved: 12, created: 0, added: [], changed: [], removed: [] });
    expect(await db.client.dataEntity.count()).toBe(12);
  });

  it("M9-I3: a redesigned page fails the step clearly, marks the recipe broken and tells the user once", async () => {
    const recipe = await saveRecipe(boardRecipe());
    sites.redesignJobs();
    for (let i = 0; i < 2; i++) {
      const { runId, status } = await run(SEARCH("net", 5));
      expect(status).toBe("FAILED");
      const step = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "search" } });
      expect(step.error).toBe(
        `Recipe jobs_search v1 no longer matches the page: "article.job" matched nothing on ${sites.url("jobs", "/search?q=net")}`,
      );
      expect(await db.client.artifact.count({ where: { runId, kind: "screenshot" } })).toBe(1);
    }
    expect(await db.client.recipeVersion.findUniqueOrThrow({ where: { recipeVersionId: recipe.recipeVersionId } })).toMatchObject({
      brokenAt: expect.any(Date) as unknown,
      brokenReason: expect.stringContaining('"article.job" matched nothing') as unknown,
    });
    expect(notified).toEqual([expect.stringContaining("recipe jobs_search v1 is broken") as unknown]);

    // M12-T1: recipe.broken, once per breakage too; a pipeline watching the site's recipes starts with it.
    const broken = emitted.filter((job) => job.event === "recipe.broken");
    expect(broken.map((job) => job.data)).toEqual([
      { site: "jobs.localhost", recipe: "jobs_search", version: 1, reason: expect.stringContaining('"article.job" matched nothing') as unknown, fixProposed: false },
    ]);
    const queue = await JobQueue.start({ connectionString: process.env.DATABASE_URL!, role: "worker" });
    try {
      const watchVersion = await createVersion(
        db.client,
        userId,
        "title: Recipe watch\ntrigger: { on: recipe.broken, site: jobs.localhost }\nsteps:\n  - id: note\n    type: test.note\n    with: { text: \"{{trigger.recipe}} v{{trigger.version}}\" }\n",
      );
      await db.client.pipeline.updateMany({ where: { versions: { some: { pipelineVersionId: watchVersion } } }, data: { enabled: true } });
      const [started] = await new Triggers(db.client, runner, queue, KeyRing.fromEnv(process.env)).fire(broken[0]);
      expect(await db.client.run.findUniqueOrThrow({ where: { runId: started } })).toMatchObject({
        pipelineVersionId: watchVersion,
        trigger: "event",
        triggerData: { site: "jobs.localhost", recipe: "jobs_search", version: 1, fixProposed: false },
      });
      await queue.boss.deleteAllJobs(QUEUES.runs);
    } finally {
      await queue.stop();
    }

    sites.reset(); // the site is back (or a new version taught): it works and is no longer marked broken
    expect((await run(SEARCH())).status).toBe("DONE");
    expect((await db.client.recipeVersion.findUniqueOrThrow({ where: { recipeVersionId: recipe.recipeVersionId } })).brokenAt).toBeNull();
  });

  it("a dry run (Try) reads the list but leaves the recipe as it is: not verified, not broken, nobody told, no fallback", async () => {
    const recipe = await saveRecipe(boardRecipe());
    const dry = async (source: string) => {
      const runId = await runner.start(await createVersion(db.client, userId, source), { trigger: "manual", dryRun: true });
      return { runId, status: await runner.advance(runId) };
    };
    const row = () => db.client.recipeVersion.findUniqueOrThrow({ where: { recipeVersionId: recipe.recipeVersionId } });

    const works = await dry(SEARCH());
    expect(works.status).toBe("DONE");
    expect((await output(works.runId, "search")).items).toHaveLength(JOBS.length);
    expect(await row()).toMatchObject({ lastVerifiedAt: null, lastItemsAt: null, brokenAt: null });

    sites.redesignJobs();
    chat.play([]);
    llm = new ScriptedLlm([]);
    const fails = await dry(SEARCH("net", 5).replace("      timeoutSeconds:", "      fallback: true\n      timeoutSeconds:"));
    expect(fails.status).toBe("FAILED");
    expect((await db.client.step.findFirstOrThrow({ where: { runId: fails.runId, stepKey: "search" } })).error).toBe(
      `Recipe jobs_search v1 doesn't match the page: "article.job" matched nothing on ${sites.url("jobs", "/search?q=net")}`,
    );
    expect(await db.client.artifact.count({ where: { runId: fails.runId, kind: "screenshot" } })).toBe(1);
    expect(await row()).toMatchObject({ brokenAt: null, proposed: null, lastVerifiedAt: null });
    expect(notified).toEqual([]);
    expect(chat.requests).toHaveLength(0);
    expect(llm.prompts).toHaveLength(0);
  });

  it("M11-I1: with fallback, the agent finds the moved list, a fix checked on the page is proposed, and the run reads with it", async () => {
    const recipe = await saveRecipe(boardRecipe());
    sites.redesignJobs();
    chat.play([click("link", /Browse jobs/), () => ({ name: "finish", input: { outcome: "done", answer: "The list shows" } })]);
    const fix = {
      url: sites.url("jobs", "/jobs?q={query}"),
      params: [{ name: "query", description: "what to search" }],
      item: "li.posting-card",
      fields: [
        { name: "url", selector: "h3 a", attr: "href", required: true },
        { name: "title", selector: "h3 a", required: true },
      ],
      key: "url",
      next: { kind: "link", selector: "a.next" },
      notes: "The list moved to /jobs",
    };
    llm = new ScriptedLlm([fix]);
    const source = SEARCH("net", 5).replace("      timeoutSeconds:", "      fallback: true\n      timeoutSeconds:");
    const { runId, status } = await run(source);
    expect(status).toBe("DONE");

    // Every posting, read with the fix across its pages.
    const { items } = await output(runId, "search");
    expect((items as { url: string }[]).map((i) => i.url)).toEqual(JOBS.map((job) => sites.url("jobs", `/jobs/${job.id}`)));
    // The agent brought the page to the list, on the board only; the writer saw the old version.
    expect(chat.results()[0]).toContain(`<page url="${sites.url("jobs", "/jobs?q=net")}"`);
    expect(llm.prompts[0]).toContain("Version 1 no longer matches the page");
    expect(sites.hits.every((hit) => hit.startsWith("jobs.localhost "))).toBe(true);

    // A proposal on the broken version, not a version: runs keep v1 until the user approves it.
    const row = await db.client.recipeVersion.findUniqueOrThrow({ where: { recipeVersionId: recipe.recipeVersionId } });
    expect(row).toMatchObject({ brokenAt: expect.any(Date) as unknown, proposedInRunId: runId, proposed: expect.objectContaining({ item: "li.posting-card" }) as unknown });
    expect(await db.client.recipeVersion.count()).toBe(1);
    expect(notified).toEqual([expect.stringContaining("The agent found a fix: approve it on the Recipes page") as unknown]);

    // The next run reads with the waiting fix: no agent, no LLM.
    chat.play([]);
    llm = new ScriptedLlm([]);
    expect((await run(source)).status).toBe("DONE");
    expect(chat.requests).toHaveLength(0);
    expect(notified).toHaveLength(1);
  });

  it("a recipe that would leave its site, or no recipe at all, fails before opening anything", async () => {
    expect((await run(SEARCH())).status).toBe("FAILED");
    expect((await db.client.step.findFirstOrThrow()).error).toContain('There is no recipe "jobs_search" yet');
    await db.client.run.deleteMany();
    await saveRecipe({ ...boardRecipe(), url: sites.url("app", "/search?q={query}") });
    expect((await run(SEARCH())).status).toBe("FAILED");
    expect((await db.client.step.findFirstOrThrow()).error).toContain("is not on jobs.localhost");
    expect(sites.hits).toEqual([]);
  });

  describe("M9-T2: teach mode", () => {
    const TEACH = () => `title: Teach
steps:
  - id: teach
    type: browser.teach
    with:
      recipe: jobs_search
      url: "${sites.url("jobs", "/search?q=net")}"
      params: { query: net }
      fields: [url, title, company, location]
`;
    const proposal = (item: string) => ({
      url: sites.url("jobs", "/search?q={query}"),
      params: [{ name: "query", description: "what to search" }],
      item,
      fields: [
        { name: "url", selector: "a.job-title", attr: "href", required: true },
        { name: "title", selector: "a.job-title", required: true },
        { name: "company", selector: ".company", required: false },
        { name: "location", selector: ".location", required: false },
      ],
      key: "url",
      empty: ".no-results",
      next: { kind: "page", url: sites.url("jobs", "/search?q={query}&page={page}"), start: 2 },
      notes: "Cards are article.job.",
    });
    const continueTakeover = async (runId: string, reason: RegExp, status: "CONTINUED" | "ABORTED" = "CONTINUED") => {
      const takeover = await until(() => db.client.takeover.findFirst({ where: { runId, status: "OPEN" } }), "the takeover");
      expect(takeover.reason).toMatch(reason);
      await db.client.takeover.update({ where: { takeoverId: takeover.takeoverId }, data: { status, resolvedAt: new Date() } });
    };

    it("the user shows the list, the LLM's recipe is checked on the page and fixed, and Continue saves it as the next version", async () => {
      await saveRecipe(boardRecipe(), 1);
      llm = new ScriptedLlm([proposal(".card"), proposal("article.job")]);
      const runId = await runner.start(await createVersion(db.client, userId, TEACH()), { trigger: "manual" });
      const advancing = runner.advance(runId);

      await continueTakeover(runId, /^Teach jobs_search: show the list to read/);
      await continueTakeover(runId, /^jobs_search: 5 items read on this page \(outlined\).*Continue saves it as v2/);
      expect(await advancing).toBe("DONE");

      // The LLM read the page's outline; its first proposal matched nothing and went back with what failed.
      expect(llm.prompts).toHaveLength(2);
      expect(llm.prompts[0]).toContain('<article.job data-id="100">');
      expect(llm.prompts[0]).toContain('<a.job-title href="/jobs/100"> Senior .NET Developer');
      expect(llm.prompts[1]).toMatch(/<problems>[\s\S]*item ".card" matches nothing on this page/);
      // The page is the cached start of both asks: the retry pays a tenth for it.
      expect(llm.cached[0]).toContain('<article.job data-id="100">');
      expect(llm.cached[1]).toBe(llm.cached[0]);

      const saved = await db.client.recipeVersion.findFirstOrThrow({ where: { version: 2 }, include: { recipe: true } });
      expect(saved).toMatchObject({ taughtInRunId: runId, recipe: { acronym: "jobs_search", site: "jobs.localhost" } });
      expect((saved.steps as Recipe).item).toBe("article.job");
      expect(await output(runId, "teach")).toMatchObject({ recipe: "jobs_search", version: 2, items: expect.any(Array) as unknown });
      expect(((await output(runId, "teach")).items as unknown[]).length).toBe(5);
      // The taught recipe reads the whole list.
      const { runId: searchRun } = await run(SEARCH());
      expect(((await output(searchRun, "search")).items as unknown[]).length).toBe(12);
    });

    it("M74-T6c2: teaching a recipe the user hasn't got makes it, titled as asked, reading the site of its address", async () => {
      llm = new ScriptedLlm([proposal("article.job")]);
      const source = TEACH().replace("      recipe: jobs_search\n", "      recipe: jobs_search\n      title: Job board\n");
      const runId = await runner.start(await createVersion(db.client, userId, source), { trigger: "manual" });
      const advancing = runner.advance(runId);
      await continueTakeover(runId, /show the list/);
      await continueTakeover(runId, /Continue saves it as v1/);
      expect(await advancing).toBe("DONE");
      expect(await db.client.recipe.findFirstOrThrow({ include: { versions: true } })).toMatchObject({
        acronym: "jobs_search",
        title: "Job board",
        site: "jobs.localhost",
        versions: [expect.objectContaining({ version: 1, taughtInRunId: runId }) as unknown],
      });
    });

    it("M74-T6c2: a recipe of that acronym made on another site meanwhile is not taught over: Continue refuses it", async () => {
      llm = new ScriptedLlm([proposal("article.job")]);
      const runId = await runner.start(await createVersion(db.client, userId, TEACH()), { trigger: "manual" });
      const advancing = runner.advance(runId);
      await continueTakeover(runId, /show the list/);
      // While the user looks at the outlined items, the acronym is taken for another site (an import).
      const other = await db.client.recipe.create({ data: { userId, acronym: "jobs_search", title: "Other", site: "other.example" } });
      await continueTakeover(runId, /Continue saves it as v1/);
      expect(await advancing).toBe("FAILED");
      const step = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "teach" } });
      expect(step.error).toContain("The recipe jobs_search reads other.example now, not jobs.localhost");
      expect(await db.client.recipe.findMany({ include: { versions: true } })).toEqual([
        expect.objectContaining({ recipeId: other.recipeId, site: "other.example", versions: [] }),
      ]);
    });

    it("a fix that fails the same way ends it, without the third call", async () => {
      llm = new ScriptedLlm([proposal(".card"), proposal(".card"), proposal("article.job")]);
      const runId = await runner.start(await createVersion(db.client, userId, TEACH()), { trigger: "manual" });
      const advancing = runner.advance(runId);
      await continueTakeover(runId, /show the list/);
      expect(await advancing).toBe("FAILED");
      expect(llm.prompts).toHaveLength(2);
      const step = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "teach" } });
      expect(step.error).toMatch(/the fix failed the same way \(item "\.card" matches nothing on this page\)/);
    });

    it("Abort discards the recipe", async () => {
      llm = new ScriptedLlm([proposal("article.job")]);
      const runId = await runner.start(await createVersion(db.client, userId, TEACH()), { trigger: "manual" });
      const advancing = runner.advance(runId);
      await continueTakeover(runId, /show the list/);
      await continueTakeover(runId, /Continue saves it as v1/, "ABORTED");
      expect(await advancing).toBe("ABORTED");
      expect(await db.client.recipe.count()).toBe(0);
    });

    // M73-T3: each check on the page sends what failed back; three that fail end it, saying the last.
    describe("what the recipe is checked for", () => {
      type Proposal = ReturnType<typeof proposal>;
      const job = (change: (p: Proposal) => Partial<Proposal>): Proposal => {
        const p = proposal("article.job");
        return { ...p, ...change(p) };
      };
      const failing = async (proposals: Proposal[]) => {
        llm = new ScriptedLlm(proposals);
        const runId = await runner.start(await createVersion(db.client, userId, TEACH()), { trigger: "manual" });
        const advancing = runner.advance(runId);
        await continueTakeover(runId, /show the list/);
        expect(await advancing).toBe("FAILED");
        expect(llm.prompts).toHaveLength(3);
        // Each retry's problems, all of them.
        const problems = llm.prompts.slice(1).map((p) =>
          /<problems>\n.*\n([\s\S]*?)\nFix it\./
            .exec(p)?.[1]
            .split("\n")
            .map((line) => line.slice(2)),
        );
        return { problems, error: (await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "teach" } })).error };
      };
      const link = (selector: string) => ({ next: { kind: "link" as const, selector } }) as unknown as Partial<Proposal>;

      it("its shape, its key, and a next link without an address", async () => {
        const { problems, error } = await failing([job(() => ({ item: "" })), job(() => ({ key: "nope" })), job(() => link(".nope"))]);
        expect(problems).toEqual([[expect.stringMatching(/^item: /)], ['key "nope" is not one of the fields']]);
        expect(error).toBe('No working recipe after 3 attempts: next link ".nope" has no href on this page');
      });

      it("its address filled with the params, a param without a value, and fields most items lack", async () => {
        const search = (query: string) => sites.url("jobs", `/search?${query}`);
        const { problems, error } = await failing([
          job(() => ({ url: search("q={query}&sort=new") })),
          job(() => ({
            url: search("q={query}&city={city}"),
            params: [
              { name: "query", description: "what to search" },
              { name: "city", description: "where" },
            ],
          })),
          job((p) => ({ fields: [...p.fields, { name: "salary", selector: ".salary", required: true }] })),
        ]);
        expect(problems).toEqual([
          [`url filled with the params gives ${search("q=net&sort=new")}, but the page is at ${search("q=net")}`],
          ['The recipe needs "city" (params.city)'],
        ]);
        expect(error).toBe(
          "No working recipe after 3 attempts: only 0 of 5 items have every required field; mark optional ones not required",
        );
      });

      it("a key that repeats, a next page without items, and one with the same items", async () => {
        const { problems, error } = await failing([
          job(() => ({ key: "location" })),
          job(() => link("div.ad a")),
          job(() => link("a.page")),
        ]);
        expect(problems).toEqual([
          ['key "location" repeats across items: it must identify each one'],
          [`the next page ${sites.url("jobs", "/promo")} has no items (if there is only one page, use next kind none)`],
        ]);
        expect(error).toBe(
          `No working recipe after 3 attempts: the next page ${sites.url("jobs", "/search?q=net&page=1")} shows the same items as the first`,
        );
      });

      it("a dry run reads the list and saves nothing; a new recipe without a title is titled by its acronym, its second page 2", async () => {
        const fieldsOfTheItem = (p: Proposal) =>
          ({
            // A field of the item itself; the visible text when the attribute is left empty.
            fields: [
              ...p.fields.map((f) => (f.name === "title" ? { ...f, attr: "" } : f)),
              { name: "id", selector: "", attr: "data-id", required: false },
            ],
            next: { kind: "none" },
          }) as unknown as Partial<Proposal>;
        llm = new ScriptedLlm([job(fieldsOfTheItem)]);
        const dry = await runner.start(await createVersion(db.client, userId, TEACH()), { trigger: "manual", dryRun: true });
        const trying = runner.advance(dry);
        await continueTakeover(dry, /show the list/);
        await continueTakeover(dry, /Continue saves it as v1/);
        expect(await trying).toBe("DONE");
        const tried = await output(dry, "teach");
        expect(tried).toMatchObject({ recipe: "jobs_search", version: null });
        expect((tried.items as Record<string, unknown>[])[0]).toMatchObject({ id: "100", title: "Senior .NET Developer" });
        expect(await db.client.recipe.count()).toBe(0);

        llm = new ScriptedLlm([
          job((p) => ({ next: { kind: "page", url: (p.next as { url: string }).url } }) as unknown as Partial<Proposal>),
        ]);
        const runId = await runner.start(await createVersion(db.client, userId, TEACH()), { trigger: "manual" });
        const advancing = runner.advance(runId);
        await continueTakeover(runId, /show the list/);
        await continueTakeover(runId, /Continue saves it as v1/);
        expect(await advancing).toBe("DONE");
        const saved = await db.client.recipe.findFirstOrThrow({ include: { versions: true } });
        expect(saved.title).toBe("Jobs search");
        expect((saved.versions[0].steps as Recipe).next).toEqual({
          kind: "page",
          url: sites.url("jobs", "/search?q={query}&page={page}"),
          start: 2,
        });
      });
    });
  });
});
