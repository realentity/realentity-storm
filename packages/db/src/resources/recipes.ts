import { type Prisma, type SiteRecipe } from "../generated/prisma/client";
import { ownerWhere, without, type Db, type NoArgs, type Owner, type UserOwner } from "./resolver";

/** A list: in the owner's recipes (every version of each), with filters, an order and one row per value of some fields. */
export type RecipeListArgs = Pick<Prisma.SiteRecipeFindManyArgs, "where" | "select" | "orderBy" | "distinct" | "take">;

/** What a write may set: never the id or the owner. */
export type RecipeData = Omit<Prisma.SiteRecipeUncheckedUpdateInput, "siteRecipeId" | "userId">;
const FIXED = ["siteRecipeId", "userId"] as const;

/**
 * M74-T6c1, one way in for site recipes (docs/design.md §2.4): the only code that queries them (the table SiteRecipes).
 * A recipe is a name with versions, one row each; every call says whose they are about. Listed within the owner's, or the
 * latest version of a name; written by the version's id.
 */
export const recipes = {
  /** The owner's recipes, every version, with filters. */
  async list<A extends RecipeListArgs = NoArgs>(
    db: Db,
    owner: Owner,
    args?: Prisma.SelectSubset<A, RecipeListArgs>,
  ): Promise<Prisma.SiteRecipeGetPayload<A>[]> {
    const asked = (args ?? {}) as RecipeListArgs;
    const rows = await db.siteRecipe.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
    return rows as unknown as Prisma.SiteRecipeGetPayload<A>[];
  },

  /** The latest version of the owner's recipe of this name: its highest `version`; or null. */
  latest: (db: Db, owner: Owner, name: string): Promise<SiteRecipe | null> =>
    db.siteRecipe.findFirst({ where: { ...ownerWhere(owner), name }, orderBy: { version: "desc" } }),

  /** A new version of one of the user's recipes. Not awaited here: it can go in a batch transaction. */
  create: (db: Db, owner: UserOwner, data: Omit<Prisma.SiteRecipeUncheckedCreateInput, "siteRecipeId" | "userId">): Prisma.PrismaPromise<SiteRecipe> =>
    db.siteRecipe.create({ data: { ...without(data, FIXED), userId: owner.userId } }),

  /** Changes a version of the owner's recipe (by its id). Not awaited here: it can go in a batch transaction. */
  update: (db: Db, owner: Owner, siteRecipeId: string, data: RecipeData): Prisma.PrismaPromise<SiteRecipe> =>
    db.siteRecipe.update({ where: { siteRecipeId, ...ownerWhere(owner) }, data: without(data, FIXED) }),
};
