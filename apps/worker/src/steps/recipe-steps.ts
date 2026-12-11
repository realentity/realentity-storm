import {
  recipes as recipeResources,
  StormRemadeError,
  type PrismaClient,
  type Recipe as RecipeRow,
  type RecipeVersion,
} from "@realentity/storm-db";
import { onSite, recipeProblems, RecipeSchema, type Recipe } from "@realentity/storm-steps";
import { type Page } from "playwright";
import { type ArtifactOwner } from "../browser/artifact-store";
import { readList, readPage, RecipeBroken, type Item } from "../browser/recipe-runner";
import { NO_ATTENTION, RunStopped, type StepContext, type StepExecutor } from "../runner/step-executor";
import { type BrowserDependencies } from "./browser-steps";
import { type RecipeFallback } from "./recipe-fallback";

/** One search per combination of list params, at most this many per step. */
const MAX_SEARCHES = 10;
/** A recipe that finds nothing (its "no results" page) for this long may no longer see the list (M18-T2). */
export const QUIET_DAYS = 7;
const DAY_MS = 86_400_000;

interface ExtractInput {
  recipes: string[];
  params: Record<string, string | string[]>;
  maxItems: number;
  fallback: boolean;
  timeoutSeconds: number;
}

/** Who runs a step, and the recipes its version holds by id (M74-T6c2). */
export type RecipesNamed = Pick<StepContext, "userId" | "recipeIds">;

/**
 * M74-T6c2: the recipe a step names by acronym: the one its version holds by id (one removed and made again since:
 * StormRemadeError); else, a version from before or one saved before the recipe was there, the user's of that acronym.
 */
export async function namedRecipe(prisma: PrismaClient, context: RecipesNamed, acronym: string): Promise<RecipeRow> {
  const owner = { userId: context.userId };
  const held = context.recipeIds ?? {};
  if (Object.hasOwn(held, acronym)) {
    const recipe = await recipeResources.tryGet(prisma, owner, held[acronym]);
    if (recipe) return recipe;
    if (await recipeResources.byAcronym(prisma, owner, acronym)) throw new StormRemadeError(`The recipe "${acronym}"`);
    throw new Error(`There is no recipe "${acronym}" any more: teach it or import it on the Recipes page, then save the pipeline again`);
  }
  const recipe = await recipeResources.byAcronym(prisma, owner, acronym);
  if (!recipe) throw new Error(`There is no recipe "${acronym}" yet: teach it or import it on the Recipes page`);
  return recipe;
}

/**
 * The latest version of the recipe a step names, checked against the recipe's site; a missing or invalid one fails
 * the step with what to do.
 */
export async function latestRecipe(
  prisma: PrismaClient,
  context: RecipesNamed,
  acronym: string,
): Promise<{ identity: RecipeRow; row: RecipeVersion; recipe: Recipe }> {
  const identity = await namedRecipe(prisma, context, acronym);
  const row = await recipeResources.versions.latest(prisma, { userId: context.userId }, identity.recipeId);
  if (!row) throw new Error(`The recipe "${acronym}" has no version yet: teach it or import it on the Recipes page`);
  const parsed = RecipeSchema.safeParse(row.steps);
  const problems = parsed.success ? recipeProblems(identity.site, parsed.data) : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  if (!parsed.success || problems.length > 0) throw new Error(`Recipe ${acronym} v${row.version} is not valid: ${problems.join("; ")}`);
  return { identity, row, recipe: parsed.data };
}

/** Every combination of the params' values: { city: ["Sofia", "Remote"] } → two searches. */
export function searches(params: Record<string, string | string[]>): Record<string, string>[] {
  let combinations: Record<string, string>[] = [{}];
  for (const [name, value] of Object.entries(params)) {
    const values = Array.isArray(value) ? value : [value];
    combinations = combinations.flatMap((combination) => values.map((v) => ({ ...combination, [name]: v })));
  }
  if (combinations.length > MAX_SEARCHES) throw new Error(`${combinations.length} searches; at most ${MAX_SEARCHES} per step`);
  return combinations;
}

/**
 * browser.extract (docs/design.md §2.4): a list read with saved recipes, headless and without an LLM. A recipe that no longer
 * matches the page fails the step with what didn't match, is marked broken and the user gets a Telegram message the first
 * time (M9-T7); one that works is marked verified. One that only ever finds its "no results" page for QUIET_DAYS is
 * told once too (M18-T2): the site may have changed so that the list looks empty. A dry run only reads.
 */
export class BrowserExtractStep implements StepExecutor {
  readonly type = "browser.extract";

  constructor(
    private readonly deps: BrowserDependencies,
    private readonly delay?: (ms: number) => Promise<void>,
    /** M11-T3: the agent and the recipe writer, for `fallback: true`; without them a broken recipe just fails. */
    private readonly fallback?: RecipeFallback,
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { recipes, params, maxItems, fallback, timeoutSeconds } = input as unknown as ExtractInput;
    const combinations = searches(params);
    const timeout = timeoutSeconds * 1000;
    const items: Item[] = [];
    const keys = new Set<string>();
    let pages = 0;

    /** Every search with one recipe, into `items`; a page that no longer matches throws RecipeBroken. */
    const readAll = async (page: Page, identity: RecipeRow, recipe: Recipe) => {
      const name = identity.acronym;
      for (const values of combinations) {
        const result = await readList(page, identity, recipe, { values, maxItems: maxItems - items.length, timeout, attention: NO_ATTENTION, delay: this.delay });
        pages += result.pages;
        for (const item of result.items) {
          const key = `${name} ${item[recipe.key]}`;
          if (keys.has(key)) continue;
          keys.add(key);
          items.push({ ...item, source: name });
        }
        if (items.length >= maxItems) break;
      }
    };

    for (const name of recipes) {
      const { identity, row, recipe } = await latestRecipe(this.deps.prisma, context, name);
      const before = items.length;
      const storageState = await this.deps.sessions.load(context.userId, identity.site);
      const lease = await this.deps.pool.lease(false, { storageState, acceptDownloads: false });
      let broken: string | null = null;
      try {
        const page = await lease.context.newPage();
        page.setDefaultTimeout(timeout);
        try {
          await readAll(page, identity, recipe);
        } catch (error) {
          if (!(error instanceof RecipeBroken)) throw error;
          await this.screenshot(page, context).catch(() => undefined);
          broken = error.message;
        }
      } finally {
        await lease.close();
      }

      if (context.dryRun) {
        // A try (the Recipes page's Try, a pipeline's dry run): it reads the same, but leaves the recipe as it is:
        // not verified, not broken, no message, no event, and no fallback (its agent, LLM and proposal).
        if (broken !== null) throw new Error(`Recipe ${name} v${row.version} doesn't match the page: ${broken}`);
      } else if (broken === null) {
        const now = new Date();
        const found = items.length > before;
        await recipeResources.versions.update(this.deps.prisma, { userId: context.userId }, row.recipeVersionId, {
          lastVerifiedAt: now,
          brokenAt: null,
          brokenReason: null,
          ...(found ? { lastItemsAt: now, quietToldAt: null } : {}),
        });
        if (!found) await this.quiet(identity, row, now);
      } else {
        const failed = `Recipe ${name} v${row.version} no longer matches the page: ${broken}`;
        if (!fallback || !this.fallback) {
          await this.markBroken(context, identity, row, broken, false);
          throw new Error(failed);
        }
        if (await context.budgetStops?.()) {
          await this.markBroken(context, identity, row, broken, false);
          throw new Error(`${failed}. The fallback needs the LLM, and the monthly budget is reached`);
        }
        let fixed: Recipe;
        try {
          fixed = await this.fallback.fix(context, identity, row, recipe, combinations[0] ?? {}, timeout);
        } catch (error) {
          if (error instanceof RunStopped) throw error;
          await this.markBroken(context, identity, row, broken, false);
          throw new Error(`${failed}. The fallback found no fix: ${error instanceof Error ? error.message : String(error)}`);
        }
        await this.markBroken(context, identity, row, broken, true);
        const again = await this.deps.pool.lease(false, { storageState, acceptDownloads: false });
        try {
          const page = await again.context.newPage();
          page.setDefaultTimeout(timeout);
          await readAll(page, identity, fixed);
        } catch (error) {
          if (!(error instanceof RecipeBroken)) throw error;
          throw new Error(`${failed}. The proposed fix didn't read every search either: ${error.message}`);
        } finally {
          await again.close();
        }
      }
      if (items.length >= maxItems) break;
    }
    return { items, pages };
  }

  private async markBroken(context: StepContext, identity: RecipeRow, row: RecipeVersion, reason: string, fixProposed: boolean): Promise<void> {
    await recipeResources.versions.update(this.deps.prisma, { userId: context.userId }, row.recipeVersionId, { brokenAt: new Date(), brokenReason: reason });
    // Once per breakage: the next failures of the same version say nothing new.
    if (!row.brokenAt) {
      const next = fixProposed
        ? "The agent found a fix: approve it on the Recipes page (runs read with it until then)."
        : "Teach it again on the Recipes page.";
      const origin = this.deps.appOrigin;
      await this.deps
        .notify?.({
          text: `Storm: recipe ${identity.acronym} v${row.version} is broken: ${reason}. ${next}`,
          buttons: origin ? [[{ text: "Open the recipe", url: `${origin}/recipes/${identity.acronym}` }]] : [],
        })
        .catch(() => undefined);
      await context.emit?.("recipe.broken", { site: identity.site, recipe: identity.acronym, version: row.version, reason, fixProposed });
    }
  }

  /** Nothing found for QUIET_DAYS (since it last found items, or was saved): told once, until it finds items again. */
  private async quiet(identity: RecipeRow, row: RecipeVersion, now: Date): Promise<void> {
    const since = row.lastItemsAt ?? row.dateCreated;
    if (row.quietToldAt || now.getTime() - since.getTime() < QUIET_DAYS * DAY_MS) return;
    await recipeResources.versions.update(this.deps.prisma, { userId: row.userId }, row.recipeVersionId, { quietToldAt: now });
    const origin = this.deps.appOrigin;
    await this.deps
      .notify?.({
        text:
          `Storm: recipe ${identity.acronym} has found nothing since ${since.toISOString().slice(0, 10)}: the site's "no results" page every time. ` +
          "If the site changed, teach it again on the Recipes page; if there's just nothing new, ignore this.",
        buttons: origin ? [[{ text: "Open the recipe", url: `${origin}/recipes/${identity.acronym}` }]] : [],
      })
      .catch(() => undefined);
  }

  private async screenshot(page: Page, context: StepContext): Promise<void> {
    await saveScreenshot(this.deps, page, context);
  }
}

async function saveScreenshot(deps: BrowserDependencies, page: Page, context: StepContext): Promise<void> {
  const owner: ArtifactOwner = { userId: context.userId, runId: context.runId, stepKey: context.stepKey, itemIndex: context.itemIndex };
  const png = await page.screenshot({ fullPage: false, timeout: 10_000 });
  await deps.artifacts.save(deps.prisma, owner, "screenshot", png, "png", "image/png");
}

/** A detail page read with something, and every required field. */
function isComplete(read: Record<string, string> | null, required: string[]): read is Record<string, string> {
  return read !== null && Object.keys(read).length > 0 && required.every((field) => read[field]);
}

interface DetailsInput {
  recipe: string;
  items: Record<string, unknown>[];
  maxItems: number;
  timeoutSeconds: number;
}

/**
 * browser.details (docs/design.md §2.4): each item's own page, opened headless at the recipe's pace, and the fields of
 * the recipe's `detail` added to the item. Only pages on the recipe's site; a page that fails or lacks a required
 * field leaves its item as it was. None of the pages with the fields means the item pages changed: the step fails,
 * saying so (the recipe's health is browser.extract's: the list still reads).
 */
export class BrowserDetailsStep implements StepExecutor {
  readonly type = "browser.details";

  constructor(
    private readonly deps: BrowserDependencies,
    private readonly delay: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { recipe: name, items, maxItems, timeoutSeconds } = input as unknown as DetailsInput;
    const { identity, row, recipe } = await latestRecipe(this.deps.prisma, context, name);
    const detail = recipe.detail;
    if (!detail) throw new Error(`Recipe ${name} v${row.version} has no detail fields: add a detail section to it on the Recipes page`);
    const site = identity.site;
    const required = Object.entries(detail.fields)
      .filter(([, field]) => field.required)
      .map(([field]) => field);
    const out = items.map((item) => ({ ...item }));
    let opened = 0;
    let found = 0;
    let firstMissing: string | null = null;

    const lease = await this.deps.pool.lease(false, { storageState: await this.deps.sessions.load(context.userId, site), acceptDownloads: false });
    try {
      const page = await lease.context.newPage();
      page.setDefaultTimeout(timeoutSeconds * 1000);
      for (const item of out) {
        if (opened >= maxItems) break;
        const link = item[detail.link];
        if (typeof link !== "string" || !onSite(link, site)) continue;
        if (opened > 0) await this.delay(recipe.delayMs);
        opened++;
        const read = await this.readDetail(page, link, site, detail.fields, timeoutSeconds * 1000).catch(() => null);
        if (isComplete(read, required)) {
          Object.assign(item, read);
          found++;
        } else firstMissing ??= link;
      }
      if (opened > 0 && found === 0) {
        await saveScreenshot(this.deps, page, context).catch(() => undefined);
        throw new Error(
          `None of the ${opened} item page${opened === 1 ? "" : "s"} opened has the detail fields of ${name} v${row.version} ` +
            `(${Object.keys(detail.fields).join(", ")}), e.g. ${firstMissing}: the pages may have changed; edit the recipe's detail section`,
        );
      }
    } finally {
      await lease.close();
    }
    return { items: out, opened, found };
  }

  private async readDetail(page: Page, url: string, site: string, fields: Recipe["fields"], timeout: number): Promise<Record<string, string>> {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout });
    await page.waitForLoadState("networkidle", { timeout: 3_000 }).catch(() => undefined);
    // Left the site (a redirect to a sign-in elsewhere): nothing read from there.
    if (!onSite(page.url(), site)) return {};
    const selectors = Object.values(fields)
      .map((field) => field.selector)
      .filter((selector): selector is string => Boolean(selector));
    if (selectors.length > 0) {
      await page
        .locator(selectors.join(", "))
        .first()
        .waitFor({ state: "attached", timeout: Math.min(timeout, 5_000) })
        .catch(() => undefined);
    }
    return readPage(page, fields);
  }
}
