-- M77-T4: data.save's collections are retired: a pipeline's items are an App's type. Their rows go, not moved (only the
-- dropped email-follow-ups example wrote them). Collections stay, for data.history's numbers (DataPoints).

-- DropForeignKey
ALTER TABLE "DataRecords" DROP CONSTRAINT "DataRecords_collectionId_fkey";

-- DropForeignKey
ALTER TABLE "DataRecords" DROP CONSTRAINT "DataRecords_userId_fkey";

-- DropTable
DROP TABLE "DataRecords";
