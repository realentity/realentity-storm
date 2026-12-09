-- M74-T6c2: a recipe is its identity (Id, acronym, title) and its site, fixed when it is made; its versions are
-- RecipeVersions. Existing rows are not converted: the dev and shadow databases are recreated (decided 2026-12-09).
DELETE FROM "SiteRecipes";

-- The versions: the old table, without the name and the site (the recipe's acronym, title and site say them now).
ALTER TABLE "SiteRecipes" RENAME TO "RecipeVersions";
ALTER TABLE "RecipeVersions" RENAME COLUMN "siteRecipeId" TO "recipeVersionId";
ALTER TABLE "RecipeVersions" RENAME CONSTRAINT "SiteRecipes_pkey" TO "RecipeVersions_pkey";
ALTER TABLE "RecipeVersions" RENAME CONSTRAINT "SiteRecipes_userId_fkey" TO "RecipeVersions_userId_fkey";
DROP INDEX "SiteRecipes_userId_name_version_key";
ALTER TABLE "RecipeVersions" DROP COLUMN "name";
ALTER TABLE "RecipeVersions" DROP COLUMN "site";

-- CreateTable
CREATE TABLE "Recipes" (
    "recipeId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "site" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Recipes_pkey" PRIMARY KEY ("recipeId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Recipes_userId_acronym_key" ON "Recipes"("userId", "acronym");

-- AddForeignKey
ALTER TABLE "Recipes" ADD CONSTRAINT "Recipes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- A version's recipe.
ALTER TABLE "RecipeVersions" ADD COLUMN "recipeId" UUID NOT NULL;
CREATE UNIQUE INDEX "RecipeVersions_recipeId_version_key" ON "RecipeVersions"("recipeId", "version");
ALTER TABLE "RecipeVersions" ADD CONSTRAINT "RecipeVersions_recipeId_fkey" FOREIGN KEY ("recipeId") REFERENCES "Recipes"("recipeId") ON DELETE CASCADE ON UPDATE CASCADE;
