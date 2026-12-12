-- M77: an App is the user's (USER) or Storm's own (SYSTEM: Topics, Site recipes, Daily digest). Each user has one row
-- of each of Storm's own, a shell with no version: its screens and steps are Storm's code. Its key says which; its
-- acronym is reserved. SYSTEM_APPS in storm-shared lists them; the seed makes them for a new user.

-- CreateEnum
CREATE TYPE "AppKind" AS ENUM ('USER', 'SYSTEM');

-- AlterTable
ALTER TABLE "Apps" ADD COLUMN     "kind" "AppKind" NOT NULL DEFAULT 'USER',
ADD COLUMN     "systemKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Apps_userId_systemKey_key" ON "Apps"("userId", "systemKey");

-- Which of Storm's own Apps: set for SYSTEM, never for the user's.
ALTER TABLE "Apps" ADD CONSTRAINT "Apps_system_key" CHECK (("kind" = 'SYSTEM') = ("systemKey" IS NOT NULL));

-- An App of the user's holding one of the reserved acronyms stops the migration (it is named), rather than one of the
-- two being renamed: pipelines name Apps by acronym. Delete or rename it, then migrate again.
DO $$
DECLARE
  holder TEXT;
BEGIN
  SELECT string_agg(format('"%s" (%s)', "name", "acronym"), ', ') INTO holder
  FROM "Apps" WHERE "acronym" IN ('topics', 'site_recipes', 'daily_digest');
  IF holder IS NOT NULL THEN
    RAISE EXCEPTION 'M77: % holds an acronym of Storm''s own Apps (topics, site_recipes, daily_digest)', holder;
  END IF;
END $$;

-- Storm's own Apps, for each user.
INSERT INTO "Apps" ("appId", "userId", "name", "acronym", "kind", "systemKey", "dateUpdated")
SELECT gen_random_uuid(), u."userId", s.title, s.key, 'SYSTEM', s.key, CURRENT_TIMESTAMP
FROM "Users" u
CROSS JOIN (VALUES ('topics', 'Topics'), ('site_recipes', 'Site recipes'), ('daily_digest', 'Daily digest')) AS s(key, title);
