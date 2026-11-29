-- AlterTable
ALTER TABLE "BuilderChats" ADD COLUMN     "appDraftId" UUID;

-- CreateTable
CREATE TABLE "AppDrafts" (
    "appDraftId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "appId" UUID,
    "name" TEXT NOT NULL,
    "baseVersionId" UUID,
    "status" TEXT NOT NULL DEFAULT 'open',
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppDrafts_pkey" PRIMARY KEY ("appDraftId")
);

-- CreateTable
CREATE TABLE "AppDraftVersions" (
    "appDraftVersionId" UUID NOT NULL,
    "appDraftId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "pipelines" JSONB NOT NULL,
    "summary" TEXT,
    "builderChatId" UUID,
    "builderMessageId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppDraftVersions_pkey" PRIMARY KEY ("appDraftVersionId")
);

-- CreateIndex
CREATE INDEX "AppDrafts_userId_status_idx" ON "AppDrafts"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AppDraftVersions_appDraftId_version_key" ON "AppDraftVersions"("appDraftId", "version");

-- AddForeignKey
ALTER TABLE "BuilderChats" ADD CONSTRAINT "BuilderChats_appDraftId_fkey" FOREIGN KEY ("appDraftId") REFERENCES "AppDrafts"("appDraftId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppDrafts" ADD CONSTRAINT "AppDrafts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppDrafts" ADD CONSTRAINT "AppDrafts_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppDraftVersions" ADD CONSTRAINT "AppDraftVersions_appDraftId_fkey" FOREIGN KEY ("appDraftId") REFERENCES "AppDrafts"("appDraftId") ON DELETE CASCADE ON UPDATE CASCADE;


-- M72-T2: one open draft per App: a saved App's by its id, a new App's by its name.
CREATE UNIQUE INDEX "AppDrafts_appId_open_key" ON "AppDrafts" ("appId") WHERE status = 'open' AND "appId" IS NOT NULL;
CREATE UNIQUE INDEX "AppDrafts_userId_name_new_open_key" ON "AppDrafts" ("userId", name) WHERE status = 'open' AND "appId" IS NULL;

-- M72-T2: the App proposals open in chats become drafts: per App, the latest one, as the draft's version 1; each of
-- its pipelines with the version it changes (none: a new pipeline). The chat it was proposed in works on the draft.
WITH open AS (
  SELECT DISTINCT ON (c."userId", m.proposal->>'appName')
    c."userId", c."builderChatId", m."builderMessageId", m.proposal, m."dateCreated"
  FROM "BuilderMessages" m
  JOIN "BuilderChats" c ON c."builderChatId" = m."builderChatId"
  WHERE m.proposal->>'kind' = 'app' AND m.proposal->>'status' = 'open'
  ORDER BY c."userId", m.proposal->>'appName', m."dateCreated" DESC
), drafts AS (
  INSERT INTO "AppDrafts" ("appDraftId", "userId", "appId", name, "baseVersionId", status, "dateCreated", "dateUpdated")
  SELECT gen_random_uuid(), o."userId", a."appId", o.proposal->>'appName', a."currentVersionId", 'open', o."dateCreated", o."dateCreated"
  FROM open o
  LEFT JOIN "Apps" a ON a."userId" = o."userId" AND a.name = o.proposal->>'appName'
  RETURNING "appDraftId", "userId", name
)
INSERT INTO "AppDraftVersions" ("appDraftVersionId", "appDraftId", version, source, pipelines, summary, "builderChatId", "builderMessageId", "dateCreated")
SELECT
  gen_random_uuid(), d."appDraftId", 1, o.proposal->>'appSource',
  COALESCE(
    (SELECT jsonb_agg(jsonb_build_object('definition', p.def, 'baseVersionId', pl."currentVersionId") ORDER BY p.ord)
     FROM jsonb_array_elements(o.proposal->'pipelines') WITH ORDINALITY AS p(def, ord)
     LEFT JOIN "Pipelines" pl ON pl."userId" = o."userId" AND pl.name = p.def->>'name' AND pl."currentVersionId" IS NOT NULL),
    '[]'::jsonb
  ),
  o.proposal->>'summary', o."builderChatId", o."builderMessageId", o."dateCreated"
FROM drafts d
JOIN open o ON o."userId" = d."userId" AND o.proposal->>'appName' = d.name;

UPDATE "BuilderChats" c SET "appDraftId" = v."appDraftId" FROM "AppDraftVersions" v WHERE v."builderChatId" = c."builderChatId";
