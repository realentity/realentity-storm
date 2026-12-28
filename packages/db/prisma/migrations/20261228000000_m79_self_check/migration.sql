-- M79-T1: the self-check writes into HealthChecks beside the server's reports: who wrote a row, a warning (ok, worth a look),
-- and what to do about it.

-- CreateEnum
CREATE TYPE "HealthSource" AS ENUM ('HOST', 'SELF');

-- AlterTable
ALTER TABLE "HealthChecks" ADD COLUMN     "advice" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "source" "HealthSource" NOT NULL DEFAULT 'HOST',
ADD COLUMN     "warning" BOOLEAN NOT NULL DEFAULT false;
