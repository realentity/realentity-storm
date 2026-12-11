-- M74-T6b2: a document is its identity (Id, acronym, title); its files are DocumentFiles, the current one the newest
-- not replaced. Existing rows are not converted: the dev and shadow databases are recreated (decided 2026-12-09).
DELETE FROM "Documents";

-- The files: the old table, without the name (the document's acronym and title say it now).
ALTER TABLE "Documents" RENAME TO "DocumentFiles";
ALTER TABLE "DocumentFiles" RENAME COLUMN "documentId" TO "documentFileId";
ALTER TABLE "DocumentFiles" RENAME CONSTRAINT "Documents_pkey" TO "DocumentFiles_pkey";
ALTER TABLE "DocumentFiles" RENAME CONSTRAINT "Documents_userId_fkey" TO "DocumentFiles_userId_fkey";
DROP INDEX "Documents_userId_name_idx";
ALTER TABLE "DocumentFiles" DROP COLUMN "name";

-- CreateTable
CREATE TABLE "Documents" (
    "documentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Documents_pkey" PRIMARY KEY ("documentId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Documents_userId_acronym_key" ON "Documents"("userId", "acronym");

-- AddForeignKey
ALTER TABLE "Documents" ADD CONSTRAINT "Documents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- A file's document.
ALTER TABLE "DocumentFiles" ADD COLUMN "documentId" UUID NOT NULL;
CREATE INDEX "DocumentFiles_documentId_idx" ON "DocumentFiles"("documentId");
ALTER TABLE "DocumentFiles" ADD CONSTRAINT "DocumentFiles_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Documents"("documentId") ON DELETE CASCADE ON UPDATE CASCADE;
