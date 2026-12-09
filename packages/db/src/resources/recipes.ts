import { type Prisma, type Recipe, type RecipeVersion } from "../generated/prisma/client";
import { chosenAcronym, orNull, ownerWhere, StormNotFoundError, without, type Db, type NoArgs, type Owner, type UserOwner } from "./resolver";

/** A recipe with its latest version (the one runs use); none only while it is being made. */
export type RecipeWithLatest = Recipe & { latest: RecipeVersion | null };

/** A list of versions: in the owner's, with filters, an order and the fields asked. */
export type RecipeVersionListArgs = Pick<Prisma.RecipeVersionFindManyArgs, "where" | "select" | "orderBy" | "take">;

/** What a write of a version may set: never its id, its recipe or its owner. */
export type RecipeVersionData = Omit<Prisma.RecipeVersionUncheckedUpdateInput, "recipeVersionId" | "recipeId" | "userId">;

/** What a write of a version never sets. A recipe itself is never changed: its acronym and site are fixed (M74-T6c2). */
const VERSION_FIXED = ["recipeVersionId", "recipeId", "userId"] as const;

/** A recipe's latest version is its highest `version`. */
const LATEST = { orderBy: { version: "desc" }, take: 1 } as const;

async function get(db: Db, owner: Owner, recipeId: string): Promise<Recipe> {
  const row = await db.recipe.findFirst({ where: { recipeId, ...ownerWhere(owner) } });
  if (!row) throw new StormNotFoundError(`recipe ${recipeId}`);
  return row;
}

/**
 * M74-T6c1, one way in for site recipes (docs/design.md §2.4): the only code that queries them (the tables Recipes and
 * RecipeVersions). Every call says whose they are about. M74-T6c2: a recipe is reached by its id or, within the user's,
 * by its acronym; its site is set when it is made and never changed. Its versions are listed within the owner's, the
 * latest one of a recipe is its highest, and a version is written by its id.
 */
export const recipes = {
  /** The owner's recipe by its id; or null. */
  tryGet: (db: Db, owner: Owner, recipeId: string): Promise<Recipe | null> => orNull(get(db, owner, recipeId)),

  /** The user's recipe of this acronym; or null. */
  byAcronym: (db: Db, owner: UserOwner, acronym: string): Promise<Recipe | null> =>
    db.recipe.findUnique({ where: { userId_acronym: { userId: owner.userId, acronym } } }),

  /** The user's recipes with these acronyms (M74-T6c2): what a pipeline names, to hold by id. */
  byAcronyms: (db: Db, owner: UserOwner, acronyms: readonly string[]) =>
    db.recipe.findMany({ where: { userId: owner.userId, acronym: { in: [...acronyms] } }, select: { recipeId: true, acronym: true } }),

  /** The owner's recipes, by acronym, each with its latest version. */
  async list(db: Db, owner: Owner): Promise<RecipeWithLatest[]> {
    const rows = await db.recipe.findMany({ where: ownerWhere(owner), include: { versions: LATEST }, orderBy: { acronym: "asc" } });
    return rows.map(({ versions, ...recipe }) => ({ ...recipe, latest: versions[0] ?? null }));
  },

  /**
   * A new recipe of the owner's, without a version yet, reading `site` only. M74-T6c2: its acronym as asked (refused when
   * it isn't one, or is taken: StormAcronymTakenError), else made from its title, free among the user's recipes.
   */
  async create(db: Db, owner: UserOwner, data: { title: string; site: string }, acronym?: string): Promise<Recipe> {
    const taken = await db.recipe.findMany({ where: { userId: owner.userId }, select: { acronym: true } });
    const free = chosenAcronym(acronym, data.title, "recipe", new Set(taken.map((r) => r.acronym)));
    return db.recipe.create({ data: { title: data.title, site: data.site, userId: owner.userId, acronym: free } });
  },

  versions: {
    /** The owner's versions, of every recipe, with filters. */
    async list<A extends RecipeVersionListArgs = NoArgs>(
      db: Db,
      owner: Owner,
      args?: Prisma.SelectSubset<A, RecipeVersionListArgs>,
    ): Promise<Prisma.RecipeVersionGetPayload<A>[]> {
      const asked = (args ?? {}) as RecipeVersionListArgs;
      const rows = await db.recipeVersion.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
      return rows as unknown as Prisma.RecipeVersionGetPayload<A>[];
    },

    /** The latest version of the owner's recipe: its highest `version`; or null. */
    latest: (db: Db, owner: Owner, recipeId: string): Promise<RecipeVersion | null> =>
      db.recipeVersion.findFirst({ where: { recipeId, ...ownerWhere(owner) }, orderBy: { version: "desc" } }),

    /**
     * A new version of the user's recipe: through the recipe, so one of another user's is refused (not found). Not
     * awaited here: it can go in a batch transaction. Its `versions` hold the one made.
     */
    create: (
      db: Db,
      owner: UserOwner,
      recipeId: string,
      data: Omit<Prisma.RecipeVersionUncheckedCreateInput, "recipeVersionId" | "recipeId" | "userId">,
    ): Prisma.PrismaPromise<Recipe & { versions: RecipeVersion[] }> =>
      db.recipe.update({
        where: { recipeId, userId: owner.userId },
        data: { versions: { create: { ...without(data, VERSION_FIXED), userId: owner.userId } } },
        include: { versions: { where: { version: data.version } } },
      }),

    /** Changes a version of the owner's recipe (by its id). Not awaited here: it can go in a batch transaction. */
    update: (db: Db, owner: Owner, recipeVersionId: string, data: RecipeVersionData): Prisma.PrismaPromise<RecipeVersion> =>
      db.recipeVersion.update({ where: { recipeVersionId, ...ownerWhere(owner) }, data: without(data, VERSION_FIXED) }),
  },
};
