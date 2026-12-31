-- M81: access tokens (Settings → Access tokens), their grants per App and type, the access log, the refused attempts
-- no token is known for, and the runs a token started.

-- AlterTable
ALTER TABLE "Runs" ADD COLUMN     "accessTokenId" UUID,
ADD COLUMN     "startedByToken" VARCHAR(100);

-- CreateTable
CREATE TABLE "AccessTokens" (
    "accessTokenId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "prefix" VARCHAR(16) NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccessTokens_pkey" PRIMARY KEY ("accessTokenId")
);

-- CreateTable
CREATE TABLE "AccessGrants" (
    "accessGrantId" UUID NOT NULL,
    "accessTokenId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "typeId" UUID,
    "read" BOOLEAN NOT NULL DEFAULT false,
    "write" BOOLEAN NOT NULL DEFAULT false,
    "changeMine" BOOLEAN NOT NULL DEFAULT false,
    "run" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "AccessGrants_pkey" PRIMARY KEY ("accessGrantId")
);

-- CreateTable
CREATE TABLE "AccessLog" (
    "accessLogEntryId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "accessTokenId" UUID NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "method" VARCHAR(10) NOT NULL,
    "route" VARCHAR(200) NOT NULL,
    "status" INTEGER NOT NULL,
    "address" VARCHAR(64),

    CONSTRAINT "AccessLog_pkey" PRIMARY KEY ("accessLogEntryId")
);

-- CreateTable
CREATE TABLE "AccessRefusals" (
    "accessRefusalId" UUID NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "method" VARCHAR(10) NOT NULL,
    "route" VARCHAR(200) NOT NULL,
    "status" INTEGER NOT NULL,
    "address" VARCHAR(64),

    CONSTRAINT "AccessRefusals_pkey" PRIMARY KEY ("accessRefusalId")
);

-- CreateIndex
CREATE UNIQUE INDEX "AccessTokens_tokenHash_key" ON "AccessTokens"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "AccessTokens_userId_name_key" ON "AccessTokens"("userId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "AccessGrants_accessTokenId_appId_typeId_key" ON "AccessGrants"("accessTokenId", "appId", "typeId");

-- CreateIndex
CREATE INDEX "AccessLog_accessTokenId_at_idx" ON "AccessLog"("accessTokenId", "at");

-- CreateIndex
CREATE INDEX "AccessLog_at_idx" ON "AccessLog"("at");

-- CreateIndex
CREATE INDEX "AccessRefusals_at_idx" ON "AccessRefusals"("at");

-- AddForeignKey
ALTER TABLE "AccessTokens" ADD CONSTRAINT "AccessTokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessGrants" ADD CONSTRAINT "AccessGrants_accessTokenId_fkey" FOREIGN KEY ("accessTokenId") REFERENCES "AccessTokens"("accessTokenId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessGrants" ADD CONSTRAINT "AccessGrants_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessGrants" ADD CONSTRAINT "AccessGrants_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "AppTypes"("typeId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessLog" ADD CONSTRAINT "AccessLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessLog" ADD CONSTRAINT "AccessLog_accessTokenId_fkey" FOREIGN KEY ("accessTokenId") REFERENCES "AccessTokens"("accessTokenId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Runs" ADD CONSTRAINT "Runs_accessTokenId_fkey" FOREIGN KEY ("accessTokenId") REFERENCES "AccessTokens"("accessTokenId") ON DELETE SET NULL ON UPDATE CASCADE;

-- By hand: run only on an App's row (all its types); changeMine only with write; the App's own row (typeId null)
-- once per token (the unique key above takes NULLs as different).
ALTER TABLE "AccessGrants" ADD CONSTRAINT "AccessGrants_run_check" CHECK (NOT "run" OR "typeId" IS NULL);
ALTER TABLE "AccessGrants" ADD CONSTRAINT "AccessGrants_changeMine_check" CHECK (NOT "changeMine" OR "write");
CREATE UNIQUE INDEX "AccessGrants_token_app_key" ON "AccessGrants" ("accessTokenId", "appId") WHERE "typeId" IS NULL;
