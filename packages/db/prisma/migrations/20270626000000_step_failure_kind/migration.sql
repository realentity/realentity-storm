-- M75-T3: a failed read says which of its kinds went wrong (connection, auth, answer, shape), on its step.

-- AlterTable
ALTER TABLE "Steps" ADD COLUMN     "failureKind" TEXT;
