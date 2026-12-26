-- Storm's database, made from prisma/schema.prisma (prisma migrate diff --from-empty --to-schema), with what the
-- schema can't express added by hand at the end. It replaces the 86 migrations before it: an installation from an
-- earlier release starts with a new database.

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "citext";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "vector";

-- CreateEnum
CREATE TYPE "RunStatus" AS ENUM ('QUEUED', 'RUNNING', 'WAITING_FOR_USER', 'DONE', 'FAILED', 'ABORTED');

-- CreateEnum
CREATE TYPE "StepStatus" AS ENUM ('PENDING', 'RUNNING', 'WAITING', 'DONE', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "ProposalStatus" AS ENUM ('PREVIEW', 'PENDING_REVIEW', 'APPROVED', 'EXECUTING', 'WAITING_FOR_USER', 'DONE', 'FAILED', 'REJECTED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "DecisionKind" AS ENUM ('APPROVED', 'EDITED', 'REJECTED');

-- CreateEnum
CREATE TYPE "RuleStatus" AS ENUM ('SUGGESTED', 'ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "ReflectionStatus" AS ENUM ('SUBMITTED', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "SuggestionStatus" AS ENUM ('OPEN', 'DONE', 'DISMISSED');

-- CreateEnum
CREATE TYPE "CredentialKind" AS ENUM ('PASSWORD', 'TOTP_SEED', 'API_KEY', 'OAUTH_TOKEN', 'STORAGE_STATE', 'DATABASE');

-- CreateEnum
CREATE TYPE "TakeoverStatus" AS ENUM ('OPEN', 'TAKEN_OVER', 'CONTINUED', 'ABORTED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "IntegrationKind" AS ENUM ('CLAUDE', 'OPENAI_COMPATIBLE', 'TELEGRAM', 'GOOGLE_OAUTH');

-- CreateEnum
CREATE TYPE "AppKind" AS ENUM ('USER', 'SYSTEM');

-- CreateEnum
CREATE TYPE "GoogleConnectionStatus" AS ENUM ('CONNECTED', 'NEEDS_RECONNECT');

-- CreateEnum
CREATE TYPE "ScheduledStartStatus" AS ENUM ('PENDING', 'STARTED', 'CANCELLED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "FactSource" AS ENUM ('FORM', 'ASKED', 'ME');

-- CreateEnum
CREATE TYPE "QuestionStatus" AS ENUM ('OPEN', 'ANSWERED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "TopicStatus" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "TopicDirectionKind" AS ENUM ('WORD', 'DOMAIN', 'PERSON', 'TEXT');

-- CreateEnum
CREATE TYPE "TopicLinkStatus" AS ENUM ('LINKED', 'SUGGESTED', 'CONFIRMED', 'REJECTED');

-- CreateEnum
CREATE TYPE "TopicLinkVia" AS ENUM ('DIRECTION', 'THREAD', 'LLM', 'USER');

-- CreateEnum
CREATE TYPE "TopicFactStatus" AS ENUM ('CURRENT', 'SUPERSEDED', 'DISPUTED', 'WRONG');

-- CreateEnum
CREATE TYPE "TopicFactSource" AS ENUM ('EMAIL', 'USER', 'FILE');

-- CreateEnum
CREATE TYPE "TopicChangeKind" AS ENUM ('ADD', 'EDIT', 'NO_LONGER_TRUE', 'WRONG', 'MOVE', 'SETTLE', 'APPLY', 'SPLIT', 'MERGE');

-- CreateEnum
CREATE TYPE "TopicSourceKind" AS ENUM ('GITHUB', 'ATTACHMENT', 'DRIVE', 'MAILBOX');

-- CreateEnum
CREATE TYPE "TopicBackfillStatus" AS ENUM ('ESTIMATING', 'ESTIMATED', 'SCREENING', 'PROPOSING', 'REVIEW', 'DONE', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "TopicSuggestionKind" AS ENUM ('DIRECTION', 'TOPIC', 'FACT');

-- CreateEnum
CREATE TYPE "TopicSuggestionStatus" AS ENUM ('OPEN', 'ACCEPTED', 'DISMISSED');

-- CreateTable
CREATE TABLE "Users" (
    "userId" UUID NOT NULL,
    "email" CITEXT NOT NULL,
    "displayName" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Users_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "UserSessions" (
    "userSessionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3),
    "ipAddress" VARCHAR(64),
    "userAgent" VARCHAR(500),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserSessions_pkey" PRIMARY KEY ("userSessionId")
);

-- CreateTable
CREATE TABLE "UserSettings" (
    "userId" UUID NOT NULL,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "pausedAt" TIMESTAMP(3),
    "rateLimits" JSONB NOT NULL DEFAULT '{}',
    "monthlyBudgetUsd" DECIMAL(10,2),
    "profile" TEXT,
    "telegramApprovals" BOOLEAN NOT NULL DEFAULT true,
    "budgetWarnedAt" TIMESTAMP(3),
    "budgetReachedAt" TIMESTAMP(3),
    "weeklyReview" BOOLEAN NOT NULL DEFAULT true,
    "morningBrief" BOOLEAN NOT NULL DEFAULT true,
    "defaultModel" TEXT,
    "embeddingsIntegrationId" UUID,
    "embeddingsModel" TEXT,
    "builderChatMaxTokens" INTEGER,
    "builderMessageMaxUsd" DECIMAL(10,2),
    "builderChatMaxUsd" DECIMAL(10,2),
    "hooksPublicUrl" TEXT,
    "artifactsRetentionDays" INTEGER,
    "takeoverTimeoutMinutes" INTEGER,
    "downloadMaxMb" INTEGER,
    "telegramBuilderChatId" UUID,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserSettings_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "Pipelines" (
    "pipelineId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "acronym" TEXT NOT NULL,
    "appId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "essential" BOOLEAN NOT NULL DEFAULT false,
    "currentVersionId" UUID,
    "autoApproveVersionId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Pipelines_pkey" PRIMARY KEY ("pipelineId")
);

-- CreateTable
CREATE TABLE "Webhooks" (
    "webhookId" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "pipelineId" UUID NOT NULL,
    "secretHash" VARCHAR(64) NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "authTag" BYTEA NOT NULL,
    "wrappedDek" BYTEA NOT NULL,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    "lastCalledAt" TIMESTAMP(3),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Webhooks_pkey" PRIMARY KEY ("webhookId")
);

-- CreateTable
CREATE TABLE "MailCursors" (
    "mailCursorId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "pipelineId" UUID NOT NULL,
    "mailbox" TEXT NOT NULL,
    "emailAccountId" UUID,
    "uidValidity" BIGINT NOT NULL,
    "lastUid" BIGINT NOT NULL,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MailCursors_pkey" PRIMARY KEY ("mailCursorId")
);

-- CreateTable
CREATE TABLE "PipelineVersions" (
    "pipelineVersionId" UUID NOT NULL,
    "pipelineId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "policy" JSONB NOT NULL,
    "changeSummary" TEXT,
    "builderChatId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "savedAt" TIMESTAMP(3),

    CONSTRAINT "PipelineVersions_pkey" PRIMARY KEY ("pipelineVersionId")
);

-- CreateTable
CREATE TABLE "BuilderChats" (
    "builderChatId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "pipelineId" UUID,
    "appId" UUID,
    "appDraftId" UUID,
    "model" TEXT NOT NULL,
    "effort" TEXT NOT NULL,
    "system" TEXT,
    "tokensUsed" INTEGER NOT NULL DEFAULT 0,
    "readOnly" BOOLEAN NOT NULL DEFAULT false,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BuilderChats_pkey" PRIMARY KEY ("builderChatId")
);

-- CreateTable
CREATE TABLE "BuilderMessages" (
    "builderMessageId" UUID NOT NULL,
    "builderChatId" UUID NOT NULL,
    "role" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "transcript" JSONB,
    "proposal" JSONB,
    "compileErrors" JSONB,
    "error" TEXT,
    "suggestionId" UUID,
    "llmUsage" JSONB,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BuilderMessages_pkey" PRIMARY KEY ("builderMessageId")
);

-- CreateTable
CREATE TABLE "Recipes" (
    "recipeId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "site" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Recipes_pkey" PRIMARY KEY ("recipeId")
);

-- CreateTable
CREATE TABLE "RecipeVersions" (
    "recipeVersionId" UUID NOT NULL,
    "recipeId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "steps" JSONB NOT NULL,
    "lastVerifiedAt" TIMESTAMP(3),
    "brokenAt" TIMESTAMP(3),
    "brokenReason" TEXT,
    "lastItemsAt" TIMESTAMP(3),
    "quietToldAt" TIMESTAMP(3),
    "taughtInRunId" UUID,
    "proposed" JSONB,
    "proposedAt" TIMESTAMP(3),
    "proposedInRunId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RecipeVersions_pkey" PRIMARY KEY ("recipeVersionId")
);

-- CreateTable
CREATE TABLE "Runs" (
    "runId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "pipelineVersionId" UUID NOT NULL,
    "trigger" TEXT NOT NULL,
    "triggerData" JSONB,
    "chainDepth" INTEGER NOT NULL DEFAULT 0,
    "triggeredByRunId" UUID,
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "stopAfter" TEXT,
    "status" "RunStatus" NOT NULL DEFAULT 'QUEUED',
    "headed" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "resumeAt" TIMESTAMP(3),
    "summary" TEXT,

    CONSTRAINT "Runs_pkey" PRIMARY KEY ("runId")
);

-- CreateTable
CREATE TABLE "Takeovers" (
    "takeoverId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "stepKey" TEXT,
    "itemIndex" INTEGER,
    "status" "TakeoverStatus" NOT NULL,
    "reason" TEXT NOT NULL,
    "url" TEXT,
    "waitsFor" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "Takeovers_pkey" PRIMARY KEY ("takeoverId")
);

-- CreateTable
CREATE TABLE "Steps" (
    "stepId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "stepKey" TEXT NOT NULL,
    "itemIndex" INTEGER,
    "type" TEXT NOT NULL,
    "status" "StepStatus" NOT NULL DEFAULT 'PENDING',
    "input" JSONB,
    "output" JSONB,
    "llmUsage" JSONB,
    "screenshot" TEXT,
    "error" TEXT,
    "failureKind" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "Steps_pkey" PRIMARY KEY ("stepId")
);

-- CreateTable
CREATE TABLE "Proposals" (
    "proposalId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "stepId" UUID NOT NULL,
    "stepKey" TEXT NOT NULL,
    "itemIndex" INTEGER,
    "status" "ProposalStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "target" TEXT NOT NULL,
    "targets" JSONB,
    "approvedNewTargets" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "originalPayload" JSONB NOT NULL,
    "finalPayload" JSONB,
    "payloadHash" VARCHAR(64),
    "reasoning" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "notifiedAt" TIMESTAMP(3),
    "telegramMessageId" INTEGER,

    CONSTRAINT "Proposals_pkey" PRIMARY KEY ("proposalId")
);

-- CreateTable
CREATE TABLE "Decisions" (
    "decisionId" UUID NOT NULL,
    "proposalId" UUID NOT NULL,
    "kind" "DecisionKind" NOT NULL,
    "diff" JSONB,
    "reason" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Decisions_pkey" PRIMARY KEY ("decisionId")
);

-- CreateTable
CREATE TABLE "Artifacts" (
    "artifactId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "runId" UUID,
    "kind" TEXT NOT NULL,
    "stepKey" TEXT,
    "itemIndex" INTEGER,
    "path" TEXT NOT NULL,
    "size" INTEGER,
    "mime" TEXT,
    "sha256" VARCHAR(64),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Artifacts_pkey" PRIMARY KEY ("artifactId")
);

-- CreateTable
CREATE TABLE "Rules" (
    "ruleId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "stepType" TEXT,
    "pipelineId" UUID,
    "text" TEXT NOT NULL,
    "rationale" TEXT,
    "status" "RuleStatus" NOT NULL DEFAULT 'SUGGESTED',
    "source" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Rules_pkey" PRIMARY KEY ("ruleId")
);

-- CreateTable
CREATE TABLE "Examples" (
    "exampleId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "stepType" TEXT NOT NULL,
    "pipelineId" UUID,
    "context" TEXT NOT NULL,
    "output" TEXT NOT NULL,
    "embedding" vector(1024),
    "embeddingModel" TEXT,
    "proposalId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Examples_pkey" PRIMARY KEY ("exampleId")
);

-- CreateTable
CREATE TABLE "Reflections" (
    "reflectionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "status" "ReflectionStatus" NOT NULL DEFAULT 'SUBMITTED',
    "batchId" TEXT,
    "since" TIMESTAMP(3) NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,
    "decisions" INTEGER NOT NULL,
    "edits" JSONB NOT NULL DEFAULT '[]',
    "unlinked" JSONB NOT NULL DEFAULT '[]',
    "llmUsage" JSONB,
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "Reflections_pkey" PRIMARY KEY ("reflectionId")
);

-- CreateTable
CREATE TABLE "PipelineSuggestions" (
    "suggestionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "pipelineId" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "rationale" TEXT,
    "status" "SuggestionStatus" NOT NULL DEFAULT 'OPEN',
    "source" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PipelineSuggestions_pkey" PRIMARY KEY ("suggestionId")
);

-- CreateTable
CREATE TABLE "Credentials" (
    "credentialId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "allowedHosts" TEXT[],
    "username" TEXT,
    "kind" "CredentialKind" NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "authTag" BYTEA NOT NULL,
    "wrappedDek" BYTEA NOT NULL,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    "lastUsedAt" TIMESTAMP(3),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Credentials_pkey" PRIMARY KEY ("credentialId")
);

-- CreateTable
CREATE TABLE "Integrations" (
    "integrationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "kind" "IntegrationKind" NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "config" JSONB NOT NULL DEFAULT '{}',
    "ciphertext" BYTEA,
    "iv" BYTEA,
    "authTag" BYTEA,
    "wrappedDek" BYTEA,
    "keyVersion" INTEGER,
    "secretHint" TEXT,
    "secretHash" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Integrations_pkey" PRIMARY KEY ("integrationId")
);

-- CreateTable
CREATE TABLE "ModelSettings" (
    "userId" UUID NOT NULL,
    "taskKey" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "effort" TEXT,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ModelSettings_pkey" PRIMARY KEY ("userId","taskKey")
);

-- CreateTable
CREATE TABLE "Documents" (
    "documentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Documents_pkey" PRIMARY KEY ("documentId")
);

-- CreateTable
CREATE TABLE "DocumentFiles" (
    "documentFileId" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "filename" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "path" TEXT NOT NULL,
    "replacedAt" TIMESTAMP(3),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocumentFiles_pkey" PRIMARY KEY ("documentFileId")
);

-- CreateTable
CREATE TABLE "HealthChecks" (
    "name" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "detail" TEXT NOT NULL,
    "reportedAt" TIMESTAMP(3) NOT NULL,
    "maxAgeHours" INTEGER NOT NULL,
    "toldProblem" BOOLEAN NOT NULL DEFAULT false,
    "toldAt" TIMESTAMP(3),

    CONSTRAINT "HealthChecks_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "ServiceHeartbeats" (
    "service" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ServiceHeartbeats_pkey" PRIMARY KEY ("service")
);

-- CreateTable
CREATE TABLE "Collections" (
    "collectionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Collections_pkey" PRIMARY KEY ("collectionId")
);

-- CreateTable
CREATE TABLE "Apps" (
    "appId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "acronym" TEXT NOT NULL,
    "currentVersionId" UUID,
    "example" JSONB,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "pausedAt" TIMESTAMP(3),
    "kind" "AppKind" NOT NULL DEFAULT 'USER',
    "systemKey" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Apps_pkey" PRIMARY KEY ("appId")
);

-- CreateTable
CREATE TABLE "AppTypes" (
    "typeId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppTypes_pkey" PRIMARY KEY ("typeId")
);

-- CreateTable
CREATE TABLE "AppFields" (
    "fieldId" UUID NOT NULL,
    "typeId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppFields_pkey" PRIMARY KEY ("fieldId")
);

-- CreateTable
CREATE TABLE "AppStates" (
    "stateId" UUID NOT NULL,
    "typeId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppStates_pkey" PRIMARY KEY ("stateId")
);

-- CreateTable
CREATE TABLE "AppUses" (
    "appUseId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "sourceAppId" UUID NOT NULL,
    "sourceTypeId" UUID NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppUses_pkey" PRIMARY KEY ("appUseId")
);

-- CreateTable
CREATE TABLE "AppFiles" (
    "appFileId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "typeId" UUID NOT NULL,
    "fieldId" UUID NOT NULL,
    "key" TEXT,
    "filename" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "path" TEXT NOT NULL,
    "thumbPath" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppFiles_pkey" PRIMARY KEY ("appFileId")
);

-- CreateTable
CREATE TABLE "AppDrafts" (
    "appDraftId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "appId" UUID,
    "name" TEXT NOT NULL,
    "baseVersionId" UUID,
    "status" TEXT NOT NULL DEFAULT 'open',
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppDrafts_pkey" PRIMARY KEY ("appDraftId")
);

-- CreateTable
CREATE TABLE "AppDraftVersions" (
    "appDraftVersionId" UUID NOT NULL,
    "appDraftId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "pipelines" JSONB NOT NULL,
    "summary" TEXT,
    "builderChatId" UUID,
    "builderMessageId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppDraftVersions_pkey" PRIMARY KEY ("appDraftVersionId")
);

-- CreateTable
CREATE TABLE "AppVersions" (
    "appVersionId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "source" TEXT NOT NULL,
    "changeSummary" TEXT,
    "refs" JSONB,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppVersions_pkey" PRIMARY KEY ("appVersionId")
);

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

-- CreateTable
CREATE TABLE "DataEntities" (
    "dataEntityId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "typeId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "extra" JSONB NOT NULL DEFAULT '{}',
    "mine" JSONB NOT NULL DEFAULT '{}',
    "mineExtra" JSONB NOT NULL DEFAULT '{}',
    "stageId" UUID,
    "stageDates" JSONB NOT NULL DEFAULT '{}',
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "DataEntities_pkey" PRIMARY KEY ("dataEntityId")
);

-- CreateTable
CREATE TABLE "DataPoints" (
    "dataPointId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataPoints_pkey" PRIMARY KEY ("dataPointId")
);

-- CreateTable
CREATE TABLE "AlertStates" (
    "alertStateId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "pipelineId" UUID NOT NULL,
    "stepKey" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,
    "since" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AlertStates_pkey" PRIMARY KEY ("alertStateId")
);

-- CreateTable
CREATE TABLE "HttpCaches" (
    "httpCacheId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "etag" TEXT,
    "lastModified" TEXT,
    "contentType" TEXT NOT NULL,
    "body" BYTEA NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HttpCaches_pkey" PRIMARY KEY ("httpCacheId")
);

-- CreateTable
CREATE TABLE "GoogleAccounts" (
    "googleAccountId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "scopes" TEXT[],
    "status" "GoogleConnectionStatus" NOT NULL DEFAULT 'CONNECTED',
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "authTag" BYTEA NOT NULL,
    "wrappedDek" BYTEA NOT NULL,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    "lastWorkedAt" TIMESTAMP(3),
    "brokenAt" TIMESTAMP(3),
    "brokenReason" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GoogleAccounts_pkey" PRIMARY KEY ("googleAccountId")
);

-- CreateTable
CREATE TABLE "ScheduledStarts" (
    "scheduledStartId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "pipelineId" UUID NOT NULL,
    "key" TEXT,
    "data" JSONB NOT NULL,
    "cancelOn" JSONB,
    "fireAt" TIMESTAMP(3) NOT NULL,
    "status" "ScheduledStartStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "scheduledByRunId" UUID,
    "runId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScheduledStarts_pkey" PRIMARY KEY ("scheduledStartId")
);

-- CreateTable
CREATE TABLE "Facts" (
    "factId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "question" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "source" "FactSource" NOT NULL,
    "site" TEXT,
    "proposalId" UUID,
    "runId" UUID,
    "uses" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" TIMESTAMP(3),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Facts_pkey" PRIMARY KEY ("factId")
);

-- CreateTable
CREATE TABLE "Questions" (
    "questionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "stepKey" TEXT NOT NULL,
    "itemIndex" INTEGER,
    "question" TEXT NOT NULL,
    "options" TEXT[],
    "site" TEXT,
    "status" "QuestionStatus" NOT NULL DEFAULT 'OPEN',
    "answer" TEXT,
    "telegramMessageId" INTEGER,
    "factId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "Questions_pkey" PRIMARY KEY ("questionId")
);

-- CreateTable
CREATE TABLE "Topics" (
    "topicId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" CITEXT NOT NULL,
    "acronym" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "status" "TopicStatus" NOT NULL DEFAULT 'ACTIVE',
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Topics_pkey" PRIMARY KEY ("topicId")
);

-- CreateTable
CREATE TABLE "TopicDirections" (
    "topicDirectionId" UUID NOT NULL,
    "topicId" UUID NOT NULL,
    "kind" "TopicDirectionKind" NOT NULL,
    "value" TEXT NOT NULL,
    "about" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TopicDirections_pkey" PRIMARY KEY ("topicDirectionId")
);

-- CreateTable
CREATE TABLE "TopicLinks" (
    "topicLinkId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "topicId" UUID NOT NULL,
    "messageId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "from" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "status" "TopicLinkStatus" NOT NULL,
    "via" "TopicLinkVia" NOT NULL,
    "evidence" TEXT NOT NULL,
    "runId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TopicLinks_pkey" PRIMARY KEY ("topicLinkId")
);

-- CreateTable
CREATE TABLE "TopicFacts" (
    "topicFactId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "topicId" UUID NOT NULL,
    "about" TEXT NOT NULL,
    "statement" TEXT NOT NULL,
    "source" "TopicFactSource" NOT NULL,
    "sourceId" TEXT,
    "sourceLabel" TEXT NOT NULL,
    "sourceDate" TIMESTAMP(3) NOT NULL,
    "quote" TEXT NOT NULL DEFAULT '',
    "status" "TopicFactStatus" NOT NULL DEFAULT 'CURRENT',
    "supersededById" UUID,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "embedding" vector(1024),
    "embeddingModel" TEXT,
    "embeddingOf" TEXT,
    "runId" UUID,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TopicFacts_pkey" PRIMARY KEY ("topicFactId")
);

-- CreateTable
CREATE TABLE "TopicChanges" (
    "topicChangeId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "topicId" UUID NOT NULL,
    "otherTopicId" UUID,
    "kind" "TopicChangeKind" NOT NULL,
    "summary" TEXT NOT NULL,
    "facts" JSONB NOT NULL,
    "links" JSONB NOT NULL DEFAULT '[]',
    "moves" JSONB NOT NULL DEFAULT '[]',
    "runId" UUID,
    "undoneAt" TIMESTAMP(3),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TopicChanges_pkey" PRIMARY KEY ("topicChangeId")
);

-- CreateTable
CREATE TABLE "TopicSources" (
    "topicSourceId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "topicId" UUID NOT NULL,
    "kind" "TopicSourceKind" NOT NULL,
    "location" TEXT NOT NULL,
    "branch" TEXT,
    "path" TEXT NOT NULL DEFAULT '**',
    "credentialId" UUID,
    "mailbox" TEXT,
    "uid" INTEGER,
    "emailAccountId" UUID,
    "googleAccountId" UUID,
    "title" TEXT NOT NULL DEFAULT '',
    "cursor" TEXT,
    "readAt" TIMESTAMP(3),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TopicSources_pkey" PRIMARY KEY ("topicSourceId")
);

-- CreateTable
CREATE TABLE "TopicPassages" (
    "topicPassageId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "topicId" UUID NOT NULL,
    "topicSourceId" UUID NOT NULL,
    "path" TEXT NOT NULL,
    "documentId" TEXT,
    "ref" TEXT NOT NULL,
    "refDate" TIMESTAMP(3) NOT NULL,
    "heading" TEXT NOT NULL DEFAULT '',
    "ordinal" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "embedding" vector(1024),
    "embeddingModel" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TopicPassages_pkey" PRIMARY KEY ("topicPassageId")
);

-- CreateTable
CREATE TABLE "TopicBackfills" (
    "topicBackfillId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "topicId" UUID NOT NULL,
    "months" INTEGER NOT NULL,
    "documents" BOOLEAN NOT NULL DEFAULT true,
    "status" "TopicBackfillStatus" NOT NULL DEFAULT 'ESTIMATING',
    "emails" JSONB NOT NULL DEFAULT '[]',
    "files" JSONB NOT NULL DEFAULT '[]',
    "estimateUsd" DOUBLE PRECISION,
    "worth" JSONB,
    "batchId" TEXT,
    "proposals" JSONB NOT NULL DEFAULT '[]',
    "applied" INTEGER NOT NULL DEFAULT 0,
    "llmUsage" JSONB,
    "error" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "TopicBackfills_pkey" PRIMARY KEY ("topicBackfillId")
);

-- CreateTable
CREATE TABLE "TopicSuggestions" (
    "topicSuggestionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "topicId" UUID,
    "kind" "TopicSuggestionKind" NOT NULL,
    "key" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "TopicSuggestionStatus" NOT NULL DEFAULT 'OPEN',
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "TopicSuggestions_pkey" PRIMARY KEY ("topicSuggestionId")
);

-- CreateTable
CREATE TABLE "TopicCosts" (
    "topicCostId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "topicId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "source" TEXT NOT NULL,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,

    CONSTRAINT "TopicCosts_pkey" PRIMARY KEY ("topicCostId")
);

-- CreateTable
CREATE TABLE "UnlinkedEmails" (
    "unlinkedEmailId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "messageId" TEXT NOT NULL,
    "from" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnlinkedEmails_pkey" PRIMARY KEY ("unlinkedEmailId")
);

-- CreateTable
CREATE TABLE "Bindings" (
    "bindingId" UUID NOT NULL,
    "pipelineId" UUID,
    "appId" UUID,
    "slot" TEXT NOT NULL,
    "credentialId" UUID,
    "emailAccountId" UUID,
    "googleAccountId" UUID,
    "text" TEXT,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Bindings_pkey" PRIMARY KEY ("bindingId")
);

-- CreateTable
CREATE TABLE "EmailAccounts" (
    "emailAccountId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "address" TEXT NOT NULL,
    "label" TEXT,
    "imapHost" TEXT NOT NULL,
    "imapPort" INTEGER NOT NULL,
    "smtpHost" TEXT NOT NULL,
    "smtpPort" INTEGER NOT NULL,
    "tls" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "authTag" BYTEA NOT NULL,
    "wrappedDek" BYTEA NOT NULL,
    "keyVersion" INTEGER NOT NULL DEFAULT 1,
    "lastUsedAt" TIMESTAMP(3),
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EmailAccounts_pkey" PRIMARY KEY ("emailAccountId")
);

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
CREATE UNIQUE INDEX "Users_email_key" ON "Users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "UserSessions_tokenHash_key" ON "UserSessions"("tokenHash");

-- CreateIndex
CREATE INDEX "UserSessions_userId_idx" ON "UserSessions"("userId");

-- CreateIndex
CREATE INDEX "Pipelines_userId_idx" ON "Pipelines"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "Pipelines_appId_acronym_key" ON "Pipelines"("appId", "acronym");

-- CreateIndex
CREATE UNIQUE INDEX "Webhooks_pipelineId_key" ON "Webhooks"("pipelineId");

-- CreateIndex
CREATE INDEX "Webhooks_userId_idx" ON "Webhooks"("userId");

-- CreateIndex
CREATE INDEX "MailCursors_userId_idx" ON "MailCursors"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "MailCursors_pipelineId_mailbox_emailAccountId_key" ON "MailCursors"("pipelineId", "mailbox", "emailAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "PipelineVersions_pipelineId_version_key" ON "PipelineVersions"("pipelineId", "version");

-- CreateIndex
CREATE INDEX "BuilderChats_userId_pipelineId_idx" ON "BuilderChats"("userId", "pipelineId");

-- CreateIndex
CREATE INDEX "BuilderMessages_builderChatId_dateCreated_idx" ON "BuilderMessages"("builderChatId", "dateCreated");

-- CreateIndex
CREATE UNIQUE INDEX "Recipes_userId_acronym_key" ON "Recipes"("userId", "acronym");

-- CreateIndex
CREATE UNIQUE INDEX "RecipeVersions_recipeId_version_key" ON "RecipeVersions"("recipeId", "version");

-- CreateIndex
CREATE INDEX "Runs_userId_status_idx" ON "Runs"("userId", "status");

-- CreateIndex
CREATE INDEX "Takeovers_runId_status_idx" ON "Takeovers"("runId", "status");

-- CreateIndex
CREATE INDEX "Steps_runId_idx" ON "Steps"("runId");

-- CreateIndex
CREATE INDEX "Proposals_userId_status_idx" ON "Proposals"("userId", "status");

-- CreateIndex
CREATE INDEX "Proposals_runId_idx" ON "Proposals"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "Decisions_proposalId_key" ON "Decisions"("proposalId");

-- CreateIndex
CREATE INDEX "Artifacts_userId_idx" ON "Artifacts"("userId");

-- CreateIndex
CREATE INDEX "Artifacts_runId_idx" ON "Artifacts"("runId");

-- CreateIndex
CREATE INDEX "Rules_userId_status_idx" ON "Rules"("userId", "status");

-- CreateIndex
CREATE INDEX "Examples_userId_stepType_idx" ON "Examples"("userId", "stepType");

-- CreateIndex
CREATE UNIQUE INDEX "Examples_proposalId_stepType_key" ON "Examples"("proposalId", "stepType");

-- CreateIndex
CREATE INDEX "Reflections_userId_startedAt_idx" ON "Reflections"("userId", "startedAt");

-- CreateIndex
CREATE INDEX "PipelineSuggestions_userId_status_idx" ON "PipelineSuggestions"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Credentials_userId_name_key" ON "Credentials"("userId", "name");

-- CreateIndex
CREATE INDEX "Integrations_userId_idx" ON "Integrations"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "Integrations_userId_name_key" ON "Integrations"("userId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Documents_userId_acronym_key" ON "Documents"("userId", "acronym");

-- CreateIndex
CREATE INDEX "DocumentFiles_documentId_idx" ON "DocumentFiles"("documentId");

-- CreateIndex
CREATE UNIQUE INDEX "Collections_userId_acronym_key" ON "Collections"("userId", "acronym");

-- CreateIndex
CREATE UNIQUE INDEX "Apps_userId_acronym_key" ON "Apps"("userId", "acronym");

-- CreateIndex
CREATE UNIQUE INDEX "Apps_userId_systemKey_key" ON "Apps"("userId", "systemKey");

-- CreateIndex
CREATE UNIQUE INDEX "AppTypes_appId_acronym_key" ON "AppTypes"("appId", "acronym");

-- CreateIndex
CREATE UNIQUE INDEX "AppFields_typeId_acronym_key" ON "AppFields"("typeId", "acronym");

-- CreateIndex
CREATE UNIQUE INDEX "AppStates_typeId_acronym_key" ON "AppStates"("typeId", "acronym");

-- CreateIndex
CREATE INDEX "AppUses_sourceAppId_idx" ON "AppUses"("sourceAppId");

-- CreateIndex
CREATE UNIQUE INDEX "AppUses_appId_name_key" ON "AppUses"("appId", "name");

-- CreateIndex
CREATE INDEX "AppFiles_typeId_key_idx" ON "AppFiles"("typeId", "key");

-- CreateIndex
CREATE INDEX "AppFiles_appId_idx" ON "AppFiles"("appId");

-- CreateIndex
CREATE INDEX "AppDrafts_userId_status_idx" ON "AppDrafts"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AppDraftVersions_appDraftId_version_key" ON "AppDraftVersions"("appDraftId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "AppVersions_appId_version_key" ON "AppVersions"("appId", "version");

-- CreateIndex
CREATE INDEX "AppSavePoints_appVersionId_idx" ON "AppSavePoints"("appVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "AppSavePoints_appId_number_key" ON "AppSavePoints"("appId", "number");

-- CreateIndex
CREATE INDEX "DataEntities_appId_idx" ON "DataEntities"("appId");

-- CreateIndex
CREATE UNIQUE INDEX "DataEntities_typeId_key_key" ON "DataEntities"("typeId", "key");

-- CreateIndex
CREATE INDEX "DataPoints_collectionId_key_at_idx" ON "DataPoints"("collectionId", "key", "at");

-- CreateIndex
CREATE INDEX "AlertStates_userId_idx" ON "AlertStates"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "AlertStates_pipelineId_stepKey_key_key" ON "AlertStates"("pipelineId", "stepKey", "key");

-- CreateIndex
CREATE UNIQUE INDEX "HttpCaches_userId_url_key" ON "HttpCaches"("userId", "url");

-- CreateIndex
CREATE UNIQUE INDEX "GoogleAccounts_userId_email_key" ON "GoogleAccounts"("userId", "email");

-- CreateIndex
CREATE INDEX "ScheduledStarts_userId_status_idx" ON "ScheduledStarts"("userId", "status");

-- CreateIndex
CREATE INDEX "ScheduledStarts_userId_key_idx" ON "ScheduledStarts"("userId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "Facts_userId_key_key" ON "Facts"("userId", "key");

-- CreateIndex
CREATE INDEX "Questions_userId_status_idx" ON "Questions"("userId", "status");

-- CreateIndex
CREATE INDEX "Questions_telegramMessageId_idx" ON "Questions"("telegramMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "Topics_userId_name_key" ON "Topics"("userId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Topics_userId_acronym_key" ON "Topics"("userId", "acronym");

-- CreateIndex
CREATE INDEX "TopicDirections_topicId_idx" ON "TopicDirections"("topicId");

-- CreateIndex
CREATE INDEX "TopicLinks_userId_status_idx" ON "TopicLinks"("userId", "status");

-- CreateIndex
CREATE INDEX "TopicLinks_userId_threadId_idx" ON "TopicLinks"("userId", "threadId");

-- CreateIndex
CREATE INDEX "TopicLinks_userId_messageId_idx" ON "TopicLinks"("userId", "messageId");

-- CreateIndex
CREATE UNIQUE INDEX "TopicLinks_topicId_messageId_key" ON "TopicLinks"("topicId", "messageId");

-- CreateIndex
CREATE INDEX "TopicFacts_topicId_status_idx" ON "TopicFacts"("topicId", "status");

-- CreateIndex
CREATE INDEX "TopicFacts_userId_sourceId_idx" ON "TopicFacts"("userId", "sourceId");

-- CreateIndex
CREATE INDEX "TopicChanges_topicId_dateCreated_idx" ON "TopicChanges"("topicId", "dateCreated");

-- CreateIndex
CREATE INDEX "TopicChanges_userId_otherTopicId_idx" ON "TopicChanges"("userId", "otherTopicId");

-- CreateIndex
CREATE INDEX "TopicSources_topicId_idx" ON "TopicSources"("topicId");

-- CreateIndex
CREATE INDEX "TopicPassages_topicSourceId_path_idx" ON "TopicPassages"("topicSourceId", "path");

-- CreateIndex
CREATE INDEX "TopicPassages_topicSourceId_documentId_idx" ON "TopicPassages"("topicSourceId", "documentId");

-- CreateIndex
CREATE INDEX "TopicPassages_topicId_idx" ON "TopicPassages"("topicId");

-- CreateIndex
CREATE INDEX "TopicBackfills_topicId_dateCreated_idx" ON "TopicBackfills"("topicId", "dateCreated");

-- CreateIndex
CREATE INDEX "TopicBackfills_userId_status_idx" ON "TopicBackfills"("userId", "status");

-- CreateIndex
CREATE INDEX "TopicSuggestions_userId_status_idx" ON "TopicSuggestions"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "TopicSuggestions_userId_key_key" ON "TopicSuggestions"("userId", "key");

-- CreateIndex
CREATE INDEX "TopicCosts_userId_day_idx" ON "TopicCosts"("userId", "day");

-- CreateIndex
CREATE UNIQUE INDEX "TopicCosts_topicId_day_source_key" ON "TopicCosts"("topicId", "day", "source");

-- CreateIndex
CREATE INDEX "UnlinkedEmails_userId_date_idx" ON "UnlinkedEmails"("userId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "UnlinkedEmails_userId_messageId_key" ON "UnlinkedEmails"("userId", "messageId");

-- CreateIndex
CREATE UNIQUE INDEX "Bindings_pipelineId_slot_key" ON "Bindings"("pipelineId", "slot");

-- CreateIndex
CREATE UNIQUE INDEX "Bindings_appId_slot_key" ON "Bindings"("appId", "slot");

-- CreateIndex
CREATE UNIQUE INDEX "EmailAccounts_userId_address_key" ON "EmailAccounts"("userId", "address");

-- CreateIndex
CREATE INDEX "AppDataActions_appId_dateCreated_idx" ON "AppDataActions"("appId", "dateCreated");

-- CreateIndex
CREATE INDEX "OutsideRequests_userId_connection_at_idx" ON "OutsideRequests"("userId", "connection", "at");

-- CreateIndex
CREATE INDEX "OutsideRequests_at_idx" ON "OutsideRequests"("at");

-- CreateIndex
CREATE UNIQUE INDEX "ApprovedTargets_appId_kind_value_key" ON "ApprovedTargets"("appId", "kind", "value");

-- AddForeignKey
ALTER TABLE "UserSessions" ADD CONSTRAINT "UserSessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSettings" ADD CONSTRAINT "UserSettings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSettings" ADD CONSTRAINT "UserSettings_embeddingsIntegrationId_fkey" FOREIGN KEY ("embeddingsIntegrationId") REFERENCES "Integrations"("integrationId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Pipelines" ADD CONSTRAINT "Pipelines_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Pipelines" ADD CONSTRAINT "Pipelines_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Webhooks" ADD CONSTRAINT "Webhooks_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Webhooks" ADD CONSTRAINT "Webhooks_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailCursors" ADD CONSTRAINT "MailCursors_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailCursors" ADD CONSTRAINT "MailCursors_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PipelineVersions" ADD CONSTRAINT "PipelineVersions_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BuilderChats" ADD CONSTRAINT "BuilderChats_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BuilderChats" ADD CONSTRAINT "BuilderChats_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BuilderChats" ADD CONSTRAINT "BuilderChats_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BuilderChats" ADD CONSTRAINT "BuilderChats_appDraftId_fkey" FOREIGN KEY ("appDraftId") REFERENCES "AppDrafts"("appDraftId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BuilderMessages" ADD CONSTRAINT "BuilderMessages_builderChatId_fkey" FOREIGN KEY ("builderChatId") REFERENCES "BuilderChats"("builderChatId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recipes" ADD CONSTRAINT "Recipes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecipeVersions" ADD CONSTRAINT "RecipeVersions_recipeId_fkey" FOREIGN KEY ("recipeId") REFERENCES "Recipes"("recipeId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecipeVersions" ADD CONSTRAINT "RecipeVersions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Runs" ADD CONSTRAINT "Runs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Runs" ADD CONSTRAINT "Runs_pipelineVersionId_fkey" FOREIGN KEY ("pipelineVersionId") REFERENCES "PipelineVersions"("pipelineVersionId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Takeovers" ADD CONSTRAINT "Takeovers_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Runs"("runId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Steps" ADD CONSTRAINT "Steps_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Runs"("runId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Proposals" ADD CONSTRAINT "Proposals_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Proposals" ADD CONSTRAINT "Proposals_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Runs"("runId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Proposals" ADD CONSTRAINT "Proposals_stepId_fkey" FOREIGN KEY ("stepId") REFERENCES "Steps"("stepId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Decisions" ADD CONSTRAINT "Decisions_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "Proposals"("proposalId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Artifacts" ADD CONSTRAINT "Artifacts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Artifacts" ADD CONSTRAINT "Artifacts_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Runs"("runId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Rules" ADD CONSTRAINT "Rules_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Examples" ADD CONSTRAINT "Examples_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Reflections" ADD CONSTRAINT "Reflections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PipelineSuggestions" ADD CONSTRAINT "PipelineSuggestions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PipelineSuggestions" ADD CONSTRAINT "PipelineSuggestions_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Credentials" ADD CONSTRAINT "Credentials_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Integrations" ADD CONSTRAINT "Integrations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModelSettings" ADD CONSTRAINT "ModelSettings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Documents" ADD CONSTRAINT "Documents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentFiles" ADD CONSTRAINT "DocumentFiles_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Documents"("documentId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentFiles" ADD CONSTRAINT "DocumentFiles_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collections" ADD CONSTRAINT "Collections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Apps" ADD CONSTRAINT "Apps_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppTypes" ADD CONSTRAINT "AppTypes_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppFields" ADD CONSTRAINT "AppFields_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "AppTypes"("typeId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppStates" ADD CONSTRAINT "AppStates_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "AppTypes"("typeId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppUses" ADD CONSTRAINT "AppUses_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppUses" ADD CONSTRAINT "AppUses_sourceAppId_fkey" FOREIGN KEY ("sourceAppId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppUses" ADD CONSTRAINT "AppUses_sourceTypeId_fkey" FOREIGN KEY ("sourceTypeId") REFERENCES "AppTypes"("typeId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppFiles" ADD CONSTRAINT "AppFiles_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppFiles" ADD CONSTRAINT "AppFiles_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "AppTypes"("typeId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppFiles" ADD CONSTRAINT "AppFiles_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "AppFields"("fieldId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppDrafts" ADD CONSTRAINT "AppDrafts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppDrafts" ADD CONSTRAINT "AppDrafts_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppDraftVersions" ADD CONSTRAINT "AppDraftVersions_appDraftId_fkey" FOREIGN KEY ("appDraftId") REFERENCES "AppDrafts"("appDraftId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppVersions" ADD CONSTRAINT "AppVersions_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppSavePoints" ADD CONSTRAINT "AppSavePoints_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppSavePoints" ADD CONSTRAINT "AppSavePoints_appVersionId_fkey" FOREIGN KEY ("appVersionId") REFERENCES "AppVersions"("appVersionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataEntities" ADD CONSTRAINT "DataEntities_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataEntities" ADD CONSTRAINT "DataEntities_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "AppTypes"("typeId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataEntities" ADD CONSTRAINT "DataEntities_stageId_fkey" FOREIGN KEY ("stageId") REFERENCES "AppStates"("stateId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataPoints" ADD CONSTRAINT "DataPoints_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataPoints" ADD CONSTRAINT "DataPoints_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collections"("collectionId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertStates" ADD CONSTRAINT "AlertStates_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertStates" ADD CONSTRAINT "AlertStates_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HttpCaches" ADD CONSTRAINT "HttpCaches_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoogleAccounts" ADD CONSTRAINT "GoogleAccounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledStarts" ADD CONSTRAINT "ScheduledStarts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledStarts" ADD CONSTRAINT "ScheduledStarts_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Facts" ADD CONSTRAINT "Facts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Questions" ADD CONSTRAINT "Questions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Questions" ADD CONSTRAINT "Questions_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Runs"("runId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Topics" ADD CONSTRAINT "Topics_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicDirections" ADD CONSTRAINT "TopicDirections_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topics"("topicId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicLinks" ADD CONSTRAINT "TopicLinks_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicLinks" ADD CONSTRAINT "TopicLinks_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topics"("topicId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicFacts" ADD CONSTRAINT "TopicFacts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicFacts" ADD CONSTRAINT "TopicFacts_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topics"("topicId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicFacts" ADD CONSTRAINT "TopicFacts_supersededById_fkey" FOREIGN KEY ("supersededById") REFERENCES "TopicFacts"("topicFactId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicChanges" ADD CONSTRAINT "TopicChanges_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicChanges" ADD CONSTRAINT "TopicChanges_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topics"("topicId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicSources" ADD CONSTRAINT "TopicSources_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicSources" ADD CONSTRAINT "TopicSources_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topics"("topicId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicSources" ADD CONSTRAINT "TopicSources_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "Credentials"("credentialId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicSources" ADD CONSTRAINT "TopicSources_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccounts"("emailAccountId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicSources" ADD CONSTRAINT "TopicSources_googleAccountId_fkey" FOREIGN KEY ("googleAccountId") REFERENCES "GoogleAccounts"("googleAccountId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicPassages" ADD CONSTRAINT "TopicPassages_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicPassages" ADD CONSTRAINT "TopicPassages_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topics"("topicId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicPassages" ADD CONSTRAINT "TopicPassages_topicSourceId_fkey" FOREIGN KEY ("topicSourceId") REFERENCES "TopicSources"("topicSourceId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicBackfills" ADD CONSTRAINT "TopicBackfills_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicBackfills" ADD CONSTRAINT "TopicBackfills_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topics"("topicId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicSuggestions" ADD CONSTRAINT "TopicSuggestions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicSuggestions" ADD CONSTRAINT "TopicSuggestions_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topics"("topicId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicCosts" ADD CONSTRAINT "TopicCosts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TopicCosts" ADD CONSTRAINT "TopicCosts_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "Topics"("topicId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UnlinkedEmails" ADD CONSTRAINT "UnlinkedEmails_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bindings" ADD CONSTRAINT "Bindings_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bindings" ADD CONSTRAINT "Bindings_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bindings" ADD CONSTRAINT "Bindings_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "Credentials"("credentialId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bindings" ADD CONSTRAINT "Bindings_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccounts"("emailAccountId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Bindings" ADD CONSTRAINT "Bindings_googleAccountId_fkey" FOREIGN KEY ("googleAccountId") REFERENCES "GoogleAccounts"("googleAccountId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailAccounts" ADD CONSTRAINT "EmailAccounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppDataActions" ADD CONSTRAINT "AppDataActions_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutsideRequests" ADD CONSTRAINT "OutsideRequests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutsideRequests" ADD CONSTRAINT "OutsideRequests_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutsideRequests" ADD CONSTRAINT "OutsideRequests_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "Pipelines"("pipelineId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutsideRequests" ADD CONSTRAINT "OutsideRequests_runId_fkey" FOREIGN KEY ("runId") REFERENCES "Runs"("runId") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedTargets" ADD CONSTRAINT "ApprovedTargets_userId_fkey" FOREIGN KEY ("userId") REFERENCES "Users"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedTargets" ADD CONSTRAINT "ApprovedTargets_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedTargets" ADD CONSTRAINT "ApprovedTargets_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "Proposals"("proposalId") ON DELETE SET NULL ON UPDATE CASCADE;


-- Not in the schema (Prisma can't express them), kept by hand:

-- A binding is a pipeline's or an App's, never both or neither (M50).
ALTER TABLE "Bindings" ADD CONSTRAINT "Bindings_one_owner" CHECK (("pipelineId" IS NULL) <> ("appId" IS NULL));

-- A system App, and only one, has a systemKey (M77).
ALTER TABLE "Apps" ADD CONSTRAINT "Apps_system_key" CHECK (("kind" = 'SYSTEM') = ("systemKey" IS NOT NULL));

-- One open draft per saved App (M72): a partial unique index.
CREATE UNIQUE INDEX "AppDrafts_appId_open_key" ON "AppDrafts" ("appId") WHERE status = 'open' AND "appId" IS NOT NULL;
