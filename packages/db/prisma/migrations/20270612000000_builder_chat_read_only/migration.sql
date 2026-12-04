-- M72-T9: a chat started as a question about runs only reads: it can't propose a change. Only adds a column.
-- AlterTable
ALTER TABLE "BuilderChats" ADD COLUMN     "readOnly" BOOLEAN NOT NULL DEFAULT false;
