-- M72-T7e: an App's history of data actions (what, when, how many; never a value). Only adds a table.
-- CreateTable
CREATE TABLE "AppDataActions" (
    "appDataActionId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "counts" JSONB NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppDataActions_pkey" PRIMARY KEY ("appDataActionId")
);

-- CreateIndex
CREATE INDEX "AppDataActions_appId_dateCreated_idx" ON "AppDataActions"("appId", "dateCreated");

-- AddForeignKey
ALTER TABLE "AppDataActions" ADD CONSTRAINT "AppDataActions_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

