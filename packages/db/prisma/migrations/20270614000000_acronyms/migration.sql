-- M74-T2a (everything by id): Apps and pipelines get an acronym, the text's key: lowercase a-z and 0-9 in words joined
-- by one _, starting with a letter, at most 64 characters, never changed. An App's is unique among the user's Apps; a
-- pipeline's in its App, or among the user's pipelines of no App. A pipeline now holds the App its current version is
-- in (appId, from that version's refs), kept by every save.
--
-- Existing ones get theirs from their names, as the api makes one from a title (acronymFromTitle): lowercase, Cyrillic
-- transliterated (Bulgaria's official system, "-ия" at a word's end "-ia"), accents dropped, anything else than a-z and
-- 0-9 one _, x_ before a leading digit; app_/pipeline_ and a piece of the id when nothing is left, and _2, _3… where two
-- would be the same. Pipelines' are made unique among all the user's pipelines, so a pipeline that moves to another App
-- keeps its own.

ALTER TABLE "Apps" ADD COLUMN "acronym" TEXT;
ALTER TABLE "Pipelines" ADD COLUMN "acronym" TEXT;
ALTER TABLE "Pipelines" ADD COLUMN "appId" UUID;

CREATE FUNCTION pg_temp.storm_acronym(title TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT trim(BOTH '_' FROM regexp_replace(
    translate(
      replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(
      replace(replace(replace(
        regexp_replace(lower(normalize(title, NFC)), 'ия($|[^[:alpha:]])', 'ia\1', 'g'),
        'щ', 'sht'), 'ж', 'zh'), 'ц', 'ts'), 'ч', 'ch'), 'ш', 'sh'), 'ю', 'yu'), 'я', 'ya'), 'ё', 'yo'), 'ї', 'yi'),
        'є', 'ye'), 'љ', 'lj'), 'њ', 'nj'), 'ђ', 'dj'), 'ѓ', 'gj'), 'ќ', 'kj'), 'ѕ', 'dz'), 'џ', 'dz'),
      'абвгдезийклмнопрстуфхъьыэіґўјћàáâãäåçèéêëìíîïñòóôõöùúûüýÿāăąćĉċčďēĕėęěĝğġģĥĩīĭįĵķĺļľńņňōŏőŕŗřśŝşšţťũūŭůűųŵŷźżžơưǎǐǒǔǖǘǚǜǟǡǧǩǫǭǰǵǹǻȁȃȅȇȉȋȍȏȑȓȕȗșțȟȧȩȫȭȯȱȳ',
      'abvgdeziyklmnoprstufhayyeigujcaaaaaaceeeeiiiinooooouuuuyyaaaccccdeeeeegggghiiiijklllnnnooorrrssssttuuuuuuwyzzzouaiouuuuuaagkoojgnaaaeeiioorruusthaeooooy'
    ),
    '[^a-z0-9]+', '_', 'g'))
$$;

-- From the name.
UPDATE "Apps" SET "acronym" = pg_temp.storm_acronym("name");
UPDATE "Pipelines" SET "acronym" = pg_temp.storm_acronym("name");
UPDATE "Apps" SET "acronym" = 'app_' || substr(replace("appId"::text, '-', ''), 1, 8) WHERE "acronym" = '';
UPDATE "Pipelines" SET "acronym" = 'pipeline_' || substr(replace("pipelineId"::text, '-', ''), 1, 8) WHERE "acronym" = '';
UPDATE "Apps" SET "acronym" = 'x_' || "acronym" WHERE "acronym" !~ '^[a-z]';
UPDATE "Pipelines" SET "acronym" = 'x_' || "acronym" WHERE "acronym" !~ '^[a-z]';
-- Room for a _N below, and no _ left at the end of a cut.
UPDATE "Apps" SET "acronym" = rtrim(left("acronym", 58), '_') WHERE length("acronym") > 58;
UPDATE "Pipelines" SET "acronym" = rtrim(left("acronym", 58), '_') WHERE length("acronym") > 58;

-- Two the same: the older keeps it, the others get _2, _3…
UPDATE "Apps" a SET "acronym" = a."acronym" || '_' || d.n
FROM (
  SELECT "appId", row_number() OVER (PARTITION BY "userId", "acronym" ORDER BY "dateCreated", "appId") AS n FROM "Apps"
) d
WHERE d."appId" = a."appId" AND d.n > 1;
UPDATE "Pipelines" p SET "acronym" = p."acronym" || '_' || d.n
FROM (
  SELECT "pipelineId", row_number() OVER (PARTITION BY "userId", "acronym" ORDER BY "dateCreated", "pipelineId") AS n
  FROM "Pipelines"
) d
WHERE d."pipelineId" = p."pipelineId" AND d.n > 1;

-- A _N that another one's name already gave ("Reading list 2" beside two "Reading list"): the later one ends with a
-- piece of its id instead.
UPDATE "Apps" a SET "acronym" = left(a."acronym", 55) || '_' || substr(replace(a."appId"::text, '-', ''), 1, 8)
FROM (
  SELECT "appId", row_number() OVER (PARTITION BY "userId", "acronym" ORDER BY "dateCreated", "appId") AS n FROM "Apps"
) d
WHERE d."appId" = a."appId" AND d.n > 1;
UPDATE "Pipelines" p SET "acronym" = left(p."acronym", 55) || '_' || substr(replace(p."pipelineId"::text, '-', ''), 1, 8)
FROM (
  SELECT "pipelineId", row_number() OVER (PARTITION BY "userId", "acronym" ORDER BY "dateCreated", "pipelineId") AS n
  FROM "Pipelines"
) d
WHERE d."pipelineId" = p."pipelineId" AND d.n > 1;

-- The App each pipeline's current version is in, when that App is still there.
UPDATE "Pipelines" p SET "appId" = a."appId"
FROM "PipelineVersions" v, "Apps" a
WHERE v."pipelineVersionId" = p."currentVersionId"
  AND v."definition" -> 'refs' ->> 'appId' = a."appId"::text;

ALTER TABLE "Apps" ALTER COLUMN "acronym" SET NOT NULL;
ALTER TABLE "Pipelines" ALTER COLUMN "acronym" SET NOT NULL;

CREATE UNIQUE INDEX "Apps_userId_acronym_key" ON "Apps"("userId", "acronym");
CREATE UNIQUE INDEX "Pipelines_appId_acronym_key" ON "Pipelines"("appId", "acronym");
-- Prisma can't express it: among the user's pipelines of no App.
CREATE UNIQUE INDEX "Pipelines_userId_acronym_no_app_key" ON "Pipelines"("userId", "acronym") WHERE "appId" IS NULL;
ALTER TABLE "Pipelines" ADD CONSTRAINT "Pipelines_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE SET NULL ON UPDATE CASCADE;

DROP FUNCTION pg_temp.storm_acronym(TEXT);
