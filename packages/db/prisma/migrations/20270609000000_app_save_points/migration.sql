-- CreateTable
CREATE TABLE "AppSavePoints" (
    "appSavePointId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "appVersionId" UUID NOT NULL,
    "pipelines" JSONB NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppSavePoints_pkey" PRIMARY KEY ("appSavePointId")
);

-- CreateIndex
CREATE INDEX "AppSavePoints_appVersionId_idx" ON "AppSavePoints"("appVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "AppSavePoints_appId_number_key" ON "AppSavePoints"("appId", "number");

-- AddForeignKey
ALTER TABLE "AppSavePoints" ADD CONSTRAINT "AppSavePoints_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppSavePoints" ADD CONSTRAINT "AppSavePoints_appVersionId_fkey" FOREIGN KEY ("appVersionId") REFERENCES "AppVersions"("appVersionId") ON DELETE CASCADE ON UPDATE CASCADE;
