import { apps as appResources, pipelines as pipelineResources, Prisma, recipes as recipeResources, type Recipe, type RecipeVersion } from "@realentity/storm-db";
import {
  acronymFromTitle,
  freeAcronym,
  SYSTEM_APPS,
  titleFromAcronym,
  type ImportRecipeRequest,
  type RecipeDetailView,
  type RecipeSummaryView,
  type RecipeVersionView,
  type TeachRecipeRequest,
  type TeachStartedView,
  type TryRecipeRequest,
} from "@realentity/storm-shared";
import { recipeProblems, RecipeSchema, siteOfUrl } from "@realentity/storm-steps";
import { BadRequestException, ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { parse as parseYaml } from "yaml";
import { PrismaService } from "../database/prisma.service";
import { PipelinesService } from "../pipelines/pipelines.service";
import { RunsService } from "../runs/runs.service";

/** How many items' own pages a Try opens, for a recipe with a detail section. */
const TRY_DETAILS = 5;

/**
 * Site recipes (docs/design.md §2.4): listed with their health, imported as a new version (checked like a taught one), or
 * taught: teach mode is a run of a "Teach <acronym>" pipeline with one browser.teach step, so it has the run page's
 * live view, takeover and history like any other headed run. M74-T6c2: a recipe is addressed by its acronym; its site
 * is fixed when it is made, from the host of its list's address.
 */
@Injectable()
export class RecipesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pipelines: PipelinesService,
    private readonly runs: RunsService,
  ) {}

  async list(userId: string): Promise<RecipeSummaryView[]> {
    const rows = await recipeResources.list(this.prisma.client, { userId });
    return rows.flatMap(({ latest, ...recipe }) =>
      latest
        ? [
            {
              ...identityView(recipe),
              version: latest.version,
              lastVerifiedAt: latest.lastVerifiedAt?.toISOString() ?? null,
              lastItemsAt: latest.lastItemsAt?.toISOString() ?? null,
              quiet: latest.quietToldAt !== null,
              brokenAt: latest.brokenAt?.toISOString() ?? null,
              brokenReason: latest.brokenReason,
              proposedAt: latest.proposedAt?.toISOString() ?? null,
              dateCreated: latest.dateCreated.toISOString(),
            },
          ]
        : [],
    );
  }

  async get(userId: string, acronym: string): Promise<RecipeDetailView> {
    const recipe = await this.recipe(userId, acronym);
    const rows = await recipeResources.versions.list(this.prisma.client, { userId }, { where: { recipeId: recipe.recipeId }, orderBy: { version: "desc" } });
    return { ...identityView(recipe), versions: rows.map(versionView) };
  }

  /**
   * The next version of the user's recipe of `acronym` (it reads its own site only), else a new recipe: titled `title`,
   * its acronym as asked or made from the title, reading the site of the recipe's `url` from now on.
   */
  async import(userId: string, body: ImportRecipeRequest): Promise<RecipeDetailView> {
    let parsed: unknown;
    try {
      parsed = parseYaml(body.source);
    } catch (error) {
      throw new BadRequestException(`Not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (parsed && typeof parsed === "object" && "steps" in parsed) {
      throw new BadRequestException(
        "This is a pipeline (it has steps): paste it on Pipelines → New pipeline. A recipe has url, item and fields, like recipes/example-jobs.yaml",
      );
    }
    const recipe = RecipeSchema.safeParse(parsed);
    if (!recipe.success) throw new BadRequestException(recipe.error.issues.map((i) => `${i.path.join(".") || "recipe"}: ${i.message}`).join("; "));
    const site = siteOfUrl(recipe.data.url);
    if (!site) throw new BadRequestException(`${recipe.data.url}: its site can't be told: an http(s) address with no {placeholder} in its host`);
    const owner = { userId };
    const existing = body.acronym ? await recipeResources.byAcronym(this.prisma.client, owner, body.acronym) : null;
    if (existing && existing.site !== site) throw new ConflictException(siteTaken(existing, site));
    const problems = recipeProblems(site, recipe.data);
    if (problems.length > 0) throw new BadRequestException(problems.join("; "));

    const made = await this.prisma.client.$transaction(async (tx) => {
      const target = existing ?? (await recipeResources.create(tx, owner, { title: body.title ?? titleFromAcronym(body.acronym!), site }, body.acronym));
      const latest = await recipeResources.versions.latest(tx, owner, target.recipeId);
      await recipeResources.versions.create(tx, owner, target.recipeId, { version: (latest?.version ?? 0) + 1, steps: recipe.data });
      return target;
    });
    return this.get(userId, made.acronym);
  }

  /**
   * M11-T3: the fix the fallback proposed for the latest version, approved: checked like an import and saved as the
   * next version (runs use it from now on); the proposal is cleared.
   */
  async approveFix(userId: string, acronym: string): Promise<RecipeDetailView> {
    const { recipe: identity, latest } = await this.latestWithFix(userId, acronym);
    const recipe = RecipeSchema.safeParse(latest.proposed);
    const problems = recipe.success ? recipeProblems(identity.site, recipe.data) : recipe.error.issues.map((i) => `${i.path.join(".") || "recipe"}: ${i.message}`);
    if (!recipe.success || problems.length > 0) throw new BadRequestException(`The proposed fix is not a valid recipe: ${problems.join("; ")}`);
    await this.prisma.client.$transaction([
      recipeResources.versions.create(this.prisma.client, { userId }, identity.recipeId, {
        version: latest.version + 1,
        steps: recipe.data,
        lastVerifiedAt: latest.proposedAt,
        taughtInRunId: latest.proposedInRunId,
      }),
      recipeResources.versions.update(this.prisma.client, { userId }, latest.recipeVersionId, { proposed: Prisma.DbNull, proposedAt: null, proposedInRunId: null }),
    ]);
    return this.get(userId, acronym);
  }

  /** M11-T3: the proposed fix, discarded; the next breakage may propose another. */
  async discardFix(userId: string, acronym: string): Promise<RecipeDetailView> {
    const { latest } = await this.latestWithFix(userId, acronym);
    await recipeResources.versions.update(this.prisma.client, { userId }, latest.recipeVersionId, { proposed: Prisma.DbNull, proposedAt: null, proposedInRunId: null });
    return this.get(userId, acronym);
  }

  private async latestWithFix(userId: string, acronym: string): Promise<{ recipe: Recipe; latest: RecipeVersion }> {
    const recipe = await this.recipe(userId, acronym);
    const latest = await recipeResources.versions.latest(this.prisma.client, { userId }, recipe.recipeId);
    if (!latest) throw new NotFoundException();
    if (latest.proposed === null) throw new BadRequestException(`${acronym} v${latest.version} has no proposed fix`);
    return { recipe, latest };
  }

  /**
   * Starts teach mode: the "Teach <acronym>" pipeline, created or given these inputs as its next version, then run. The
   * user's recipe of `acronym` gets its next version (on its own site only), else the step makes a new one, titled
   * `title`, that reads the site of `url`.
   */
  async teach(userId: string, body: TeachRecipeRequest): Promise<TeachStartedView> {
    const site = siteOfUrl(body.url);
    if (!site) throw new BadRequestException(`${body.url} is not an address a recipe can read`);
    const existing = body.acronym ? await recipeResources.byAcronym(this.prisma.client, { userId }, body.acronym) : null;
    if (existing && existing.site !== site) throw new ConflictException(siteTaken(existing, site));
    // A new recipe without an acronym: the one its title makes, free among the user's recipes, so the step makes it.
    const acronym = existing?.acronym ?? body.acronym ?? (await this.freeAcronym(userId, body.title!));
    const title = existing ? undefined : (body.title ?? titleFromAcronym(acronym));
    const pipelineName = `Teach ${acronym}`;
    // JSON is YAML: the compiler checks it like any pipeline (the url on the recipe's site is checked by the step).
    const source = JSON.stringify({
      title: pipelineName,
      app: SYSTEM_APPS.site_recipes.acronym,
      description: `Teach mode for the recipe ${acronym}: you show the list in the live browser, then check what it reads.`,
      steps: [
        {
          id: "teach",
          type: "browser.teach",
          with: {
            recipe: acronym,
            ...(title ? { title } : {}),
            url: body.url,
            params: body.params,
            ...(body.fields ? { fields: body.fields } : {}),
            ...(body.hint ? { hint: body.hint } : {}),
          },
        },
      ],
    });
    const pipelineId = await this.pipelineFor(userId, pipelineName, source);
    const run = await this.runs.start(userId, pipelineId, false);
    return { runId: run.runId, pipelineId };
  }

  /**
   * Try: a dry run of the "Try <acronym>" pipeline, browser.extract with the latest version and these params. A dry run
   * only reads: the recipe isn't marked verified or broken, nobody is told, the fallback doesn't run.
   */
  async try(userId: string, acronym: string, body: TryRecipeRequest): Promise<TeachStartedView> {
    const recipe = await recipeResources.byAcronym(this.prisma.client, { userId }, acronym);
    const latest = recipe ? await recipeResources.versions.latest(this.prisma.client, { userId }, recipe.recipeId) : null;
    if (!latest) throw new NotFoundException(`There is no recipe ${acronym}`);
    const pipelineName = `Try ${acronym}`;
    const source = JSON.stringify({
      title: pipelineName,
      app: SYSTEM_APPS.site_recipes.acronym,
      description: `Tries the recipe ${acronym} from its page: a dry run that reads the list and changes nothing.`,
      steps: [
        { id: "read", type: "browser.extract", with: { recipes: [acronym], params: body.params, maxItems: body.maxItems } },
        // With a detail section: the first few items' own pages too, to see those fields.
        ...(RecipeSchema.safeParse(latest.steps).data?.detail
          ? [{ id: "details", type: "browser.details", with: { recipe: acronym, items: "{{read.items}}", maxItems: TRY_DETAILS } }]
          : []),
      ],
    });
    const pipelineId = await this.pipelineFor(userId, pipelineName, source);
    const run = await this.runs.start(userId, pipelineId, true);
    return { runId: run.runId, pipelineId };
  }

  private async recipe(userId: string, acronym: string): Promise<Recipe> {
    const recipe = await recipeResources.byAcronym(this.prisma.client, { userId }, acronym);
    if (!recipe) throw new NotFoundException();
    return recipe;
  }

  /** The acronym a new recipe with this title gets: made from it, free among the user's recipes. */
  private async freeAcronym(userId: string, title: string): Promise<string> {
    const taken = new Set((await recipeResources.list(this.prisma.client, { userId })).map((r) => r.acronym));
    const made = acronymFromTitle(title);
    if (!made) throw new BadRequestException(`"${title}" makes no acronym: give one`);
    return freeAcronym(made, taken);
  }

  /**
   * The pipeline called `name` with `source` as its current version: created the first time, a new version after. It
   * is in the Site recipes App (M77: Storm's own, which only Storm writes such pipelines into); the one with that title
   * there (M74: never a pick among several).
   */
  private async pipelineFor(userId: string, name: string, source: string): Promise<string> {
    const { appId } = await appResources.system(this.prisma.client, { userId }, "site_recipes");
    const existing = await pipelineResources.tryFind(this.prisma.client, { userId }, { kind: "pipeline", title: name, scope: { appId } });
    if (!existing) return (await this.pipelines.create(userId, source)).pipelineId;
    await this.pipelines.addVersion(userId, existing.pipelineId, source).catch((error: unknown) => {
      // The same inputs as last time: run the current version again.
      if (!(error instanceof UnprocessableEntityException)) throw error;
    });
    return existing.pipelineId;
  }
}

/** M74-T6c2: a recipe's site is fixed: another site's list is another recipe. */
function siteTaken(recipe: Recipe, site: string): string {
  return `The recipe ${recipe.acronym} reads ${recipe.site}, not ${site}: a recipe's site never changes; give another acronym for a recipe of ${site}`;
}

function identityView(recipe: Recipe) {
  return { recipeId: recipe.recipeId, acronym: recipe.acronym, title: recipe.title, site: recipe.site };
}

function versionView(row: RecipeVersion): RecipeVersionView {
  return {
    version: row.version,
    recipe: row.steps,
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    lastItemsAt: row.lastItemsAt?.toISOString() ?? null,
    quiet: row.quietToldAt !== null,
    brokenAt: row.brokenAt?.toISOString() ?? null,
    brokenReason: row.brokenReason,
    taughtInRunId: row.taughtInRunId,
    proposed: row.proposed,
    proposedAt: row.proposedAt?.toISOString() ?? null,
    proposedInRunId: row.proposedInRunId,
    dateCreated: row.dateCreated.toISOString(),
  };
}
