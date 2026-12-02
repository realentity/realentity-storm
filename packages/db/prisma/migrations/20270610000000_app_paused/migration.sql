-- M72-T7e: when the user paused an App (null: it runs). Only adds a column.
-- AlterTable
ALTER TABLE "Apps" ADD COLUMN     "pausedAt" TIMESTAMP(3);
