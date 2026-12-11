-- M74-T5b1 (everything by id): data items, an App's files and the uses chosen refer to their data type by its id (a
-- file to its field too), no longer by its acronym. The ids are those M74-T4a gave the types and fields of each App's
-- current version.
--
-- A row whose type (or field) that version doesn't have is no part of the App any more: it goes. An App's save is
-- refused while a type it removes has data items (M72-T7e), so there should be none; if there are, they could only come
-- back by a type made again with the same acronym, which is a new type since M74.

-- Data items: their type by id.
ALTER TABLE "DataEntities" ADD COLUMN "typeId" UUID;
UPDATE "DataEntities" d SET "typeId" = t."typeId" FROM "AppTypes" t WHERE t."appId" = d."appId" AND t."acronym" = d."type";
DELETE FROM "DataEntities" WHERE "typeId" IS NULL;
ALTER TABLE "DataEntities" ALTER COLUMN "typeId" SET NOT NULL;
DROP INDEX "DataEntities_appId_type_key_key";
ALTER TABLE "DataEntities" DROP COLUMN "type";
CREATE UNIQUE INDEX "DataEntities_typeId_key_key" ON "DataEntities"("typeId", "key");
CREATE INDEX "DataEntities_appId_idx" ON "DataEntities"("appId");
-- A type with data items isn't removed (NO ACTION: checked as the statement ends, so an App's deletion, which takes
-- both, goes through).
ALTER TABLE "DataEntities" ADD CONSTRAINT "DataEntities_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "AppTypes"("typeId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- Files: their type and field by id.
ALTER TABLE "AppFiles" ADD COLUMN "typeId" UUID, ADD COLUMN "fieldId" UUID;
UPDATE "AppFiles" f SET "typeId" = t."typeId", "fieldId" = fl."fieldId"
FROM "AppTypes" t JOIN "AppFields" fl ON fl."typeId" = t."typeId"
WHERE t."appId" = f."appId" AND t."acronym" = f."type" AND fl."acronym" = f."field";
DELETE FROM "AppFiles" WHERE "fieldId" IS NULL;
ALTER TABLE "AppFiles" ALTER COLUMN "typeId" SET NOT NULL, ALTER COLUMN "fieldId" SET NOT NULL;
DROP INDEX "AppFiles_appId_type_key_idx";
ALTER TABLE "AppFiles" DROP COLUMN "type", DROP COLUMN "field";
CREATE INDEX "AppFiles_typeId_key_idx" ON "AppFiles"("typeId", "key");
CREATE INDEX "AppFiles_appId_idx" ON "AppFiles"("appId");
ALTER TABLE "AppFiles" ADD CONSTRAINT "AppFiles_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "AppTypes"("typeId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AppFiles" ADD CONSTRAINT "AppFiles_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "AppFields"("fieldId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Uses chosen: the type they read by id; one whose type is gone is unfilled again.
ALTER TABLE "AppUses" ADD COLUMN "sourceTypeId" UUID;
UPDATE "AppUses" u SET "sourceTypeId" = t."typeId" FROM "AppTypes" t WHERE t."appId" = u."sourceAppId" AND t."acronym" = u."sourceType";
DELETE FROM "AppUses" WHERE "sourceTypeId" IS NULL;
ALTER TABLE "AppUses" ALTER COLUMN "sourceTypeId" SET NOT NULL;
ALTER TABLE "AppUses" DROP COLUMN "sourceType";
ALTER TABLE "AppUses" ADD CONSTRAINT "AppUses_sourceTypeId_fkey" FOREIGN KEY ("sourceTypeId") REFERENCES "AppTypes"("typeId") ON DELETE CASCADE ON UPDATE CASCADE;
