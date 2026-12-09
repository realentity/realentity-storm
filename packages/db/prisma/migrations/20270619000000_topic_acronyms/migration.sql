-- M74-T6a2: a topic's acronym (snake_case, unique per user, never changed); its name is its title.
ALTER TABLE "Topics" ADD COLUMN "acronym" TEXT;
-- Existing rows: a placeholder acronym (t_ and the id's hex); the dev and shadow databases are recreated (decided 2026-12-08).
UPDATE "Topics" SET "acronym" = 't_' || replace("topicId"::text, '-', '');
ALTER TABLE "Topics" ALTER COLUMN "acronym" SET NOT NULL;
CREATE UNIQUE INDEX "Topics_userId_acronym_key" ON "Topics"("userId", "acronym");
