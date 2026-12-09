-- M74-T6d2: a collection is its identity (Id, acronym, title), one kind for data.save's rows and data.history's numbers;
-- its rows (DataRecords) and numbers (DataPoints) refer to it by id. Existing rows are not converted: the
-- databases are recreated (decided 2026-12-09).
DELETE FROM "DataRecords";
DELETE FROM "DataPoints";

-- CreateTable
CREATE TABLE "Collections" (
    "collectionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Collections_pkey" PRIMARY KEY ("collectionId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Collections_userId_acronym_key" ON "Collections"("userId", "acronym");

-- AddForeignKey
ALTER TABLE "Collections" ADD CONSTRAINT "Collections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- A row's collection, by id.
DROP INDEX "DataRecords_userId_collection_key_key";
ALTER TABLE "DataRecords" DROP COLUMN "collection";
ALTER TABLE "DataRecords" ADD COLUMN "collectionId" UUID NOT NULL;
CREATE UNIQUE INDEX "DataRecords_collectionId_key_key" ON "DataRecords"("collectionId", "key");
ALTER TABLE "DataRecords" ADD CONSTRAINT "DataRecords_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collections"("collectionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- A number's collection, by id.
DROP INDEX "DataPoints_userId_collection_key_at_idx";
ALTER TABLE "DataPoints" DROP COLUMN "collection";
ALTER TABLE "DataPoints" ADD COLUMN "collectionId" UUID NOT NULL;
CREATE INDEX "DataPoints_collectionId_key_at_idx" ON "DataPoints"("collectionId", "key", "at");
ALTER TABLE "DataPoints" ADD CONSTRAINT "DataPoints_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collections"("collectionId") ON DELETE CASCADE ON UPDATE CASCADE;
