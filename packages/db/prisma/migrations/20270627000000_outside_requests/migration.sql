-- M75-T4: every outside request a step made, one row each, for Settings → Outside systems; kept 30 days.

-- CreateTable
CREATE TABLE "OutsideRequests" (
    "requestId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appId" UUID,
    "pipelineId" UUID,
    "runId" UUID,
    "stepKey" TEXT,
    "stepType" TEXT NOT NULL,
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "connection" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "status" INTEGER,
    "failureKind" TEXT,
    "durationMs" INTEGER NOT NULL,
    "using" TEXT[],

    CONSTRAINT "OutsideRequests_pkey" PRIMARY KEY ("requestId")
);

-- CreateIndex
CREATE INDEX "OutsideRequests_userId_connection_at_idx" ON "OutsideRequests"("userId", "connection", "at");

-- CreateIndex
CREATE INDEX "OutsideRequests_at_idx" ON "OutsideRequests"("at");

-- AddForeignKey
ALTER TABLE "OutsideRequests" ADD CONSTRAINT "OutsideRequests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutsideRequests" ADD CONSTRAINT "OutsideRequests_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutsideRequests" ADD CONSTRAINT "OutsideRequests_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutsideRequests" ADD CONSTRAINT "OutsideRequests_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Runs"("runId") ON DELETE SET NULL ON UPDATE CASCADE;

