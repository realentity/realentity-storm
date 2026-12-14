-- CreateTable
CREATE TABLE "ApprovedTargets" (
    "approvedTargetId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "firstApprovedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastApprovedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "proposalId" UUID,

    CONSTRAINT "ApprovedTargets_pkey" PRIMARY KEY ("approvedTargetId")
);

-- CreateIndex
CREATE UNIQUE INDEX "ApprovedTargets_appId_kind_value_key" ON "ApprovedTargets"("appId", "kind", "value");

-- AddForeignKey
ALTER TABLE "ApprovedTargets" ADD CONSTRAINT "ApprovedTargets_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedTargets" ADD CONSTRAINT "ApprovedTargets_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedTargets" ADD CONSTRAINT "ApprovedTargets_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "Proposals"("proposalId") ON DELETE SET NULL ON UPDATE CASCADE;

