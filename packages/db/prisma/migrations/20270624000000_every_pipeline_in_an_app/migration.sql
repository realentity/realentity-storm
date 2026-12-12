-- M77-T3c2: every pipeline is in an App. The pipelines of no App go into one: the ones Storm's own Apps set up into
-- those (told apart by their steps, as their pages do), every other one into a small App of its own (titled as it, its
-- acronym the pipeline's, made free; one version: its title and acronym, keeping nothing). Their current version and
-- their draft name it (`app`, `refs.appId`); older versions stay as they were. Then a pipeline's App is required, and an
-- App with pipelines can't be deleted (its pipelines go first, as the api already does). Run again, it changes nothing.
DO $$
DECLARE
  p RECORD;
  def JSONB;
  steps JSONB;
  sys TEXT;
  app_id UUID;
  acr TEXT;
  title TEXT;
  n INT;
  version_id UUID;
BEGIN
  FOR p IN SELECT * FROM "Pipelines" WHERE "appId" IS NULL ORDER BY "dateCreated", "pipelineId" LOOP
    -- What it is: its current version, else its draft (one only dry-run).
    SELECT v."definition" INTO def FROM "PipelineVersions" v
    WHERE v."pipelineId" = p."pipelineId"
    ORDER BY (v."pipelineVersionId" = p."currentVersionId") DESC, v."version" DESC
    LIMIT 1;
    steps := COALESCE(def -> 'steps', '[]'::JSONB);
    sys := CASE
      WHEN EXISTS (
        SELECT 1 FROM jsonb_array_elements(steps) s
        WHERE s ->> 'type' IN ('topic.extract', 'topic.tidy')
          OR (s ->> 'type' = 'email.draftReply' AND s ->> 'forEach' LIKE '%.linked}}%')
      ) THEN 'topics'
      WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(steps) s WHERE s ->> 'type' = 'browser.teach')
        OR (p."name" LIKE 'Try %' AND jsonb_array_length(steps) > 0
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(steps) s WHERE s ->> 'type' <> 'browser.extract'))
        THEN 'site_recipes'
      WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(steps) s WHERE s ->> 'type' = 'notify.digest') THEN 'daily_digest'
    END;

    IF sys IS NOT NULL THEN
      SELECT a."appId", a."acronym" INTO app_id, acr FROM "Apps" a WHERE a."userId" = p."userId" AND a."systemKey" = sys;
    END IF;
    IF app_id IS NULL THEN
      -- A small App of its own: the pipeline's acronym, free among the user's Apps and never a reserved one.
      acr := p."acronym";
      n := 2;
      WHILE acr IN ('topics', 'site_recipes', 'daily_digest')
        OR EXISTS (SELECT 1 FROM "Apps" a WHERE a."userId" = p."userId" AND a."acronym" = acr) LOOP
        acr := p."acronym" || '_' || n;
        n := n + 1;
      END LOOP;
      title := btrim(left(p."name", 60));
      app_id := gen_random_uuid();
      version_id := gen_random_uuid();
      INSERT INTO "Apps" ("appId", "userId", "name", "acronym", "dateUpdated")
      VALUES (app_id, p."userId", title, acr, CURRENT_TIMESTAMP);
      INSERT INTO "AppVersions" ("appVersionId", "appId", "version", "definition", "source", "refs")
      VALUES (
        version_id, app_id, 1,
        jsonb_build_object('title', title, 'acronym', acr, 'icon', 'list', 'pages', '[]'::JSONB, 'types', '{}'::JSONB),
        'title: ' || to_json(title)::TEXT || E'\nacronym: ' || acr || E'\n',
        '{"pipelines": {}}'::JSONB
      );
      UPDATE "Apps" SET "currentVersionId" = version_id WHERE "appId" = app_id;
    END IF;

    UPDATE "Pipelines" SET "appId" = app_id WHERE "pipelineId" = p."pipelineId";
    UPDATE "PipelineVersions" v
    SET "definition" = v."definition" || jsonb_build_object(
      'app', acr,
      'refs', COALESCE(v."definition" -> 'refs', '{}'::JSONB) || jsonb_build_object('appId', app_id)
    )
    WHERE v."pipelineId" = p."pipelineId" AND (v."pipelineVersionId" = p."currentVersionId" OR v."savedAt" IS NULL);
    app_id := NULL;
  END LOOP;
END $$;

-- The scope of the pipelines of no App goes with them.
DROP INDEX IF EXISTS "Pipelines_userId_acronym_no_app_key";

-- AlterTable
ALTER TABLE "Pipelines" ALTER COLUMN "appId" SET NOT NULL;

-- AddForeignKey: an App with pipelines isn't deleted (SetNull before); checked at the end of the statement, so a user
-- deleted goes with both.
ALTER TABLE "Pipelines" DROP CONSTRAINT IF EXISTS "Pipelines_appId_fkey";
ALTER TABLE "Pipelines" ADD CONSTRAINT "Pipelines_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE NO ACTION ON UPDATE CASCADE;
