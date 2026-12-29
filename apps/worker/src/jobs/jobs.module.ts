import { googleAccounts, Integrations } from "@realentity/storm-db";
import { embeddingsFrom, llmOver, ModelRouter, type LlmBatches, type LlmChat, type LlmClient } from "@realentity/storm-llm";
import { TopicBackfills } from "../sources/backfill";
import { JobQueue } from "@realentity/storm-queue";
import { KeyRing } from "@realentity/storm-crypto";
import { sendTelegramMessage, type ServerEnv, type TelegramMessage } from "@realentity/storm-shared";
import { defaultCatalog, StepCatalog } from "@realentity/storm-steps";
import { Injectable, Logger, Module, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { SERVER_ENV } from "../config/server-env";
import { PrismaService } from "../database/prisma.service";
import { ArtifactStore } from "../browser/artifact-store";
import { BrowserPool } from "../browser/browser-pool";
import { DocumentStore } from "../browser/document-store";
import { SessionStore } from "../browser/session-store";
import { PipelineRunner, type EventSink } from "../runner/pipeline-runner";
import { eventSink } from "./event-sink";
import { TakeoverDesk } from "../runner/takeovers";
import { LaterStarts } from "../runner/later";
import { Asker } from "../learning/asker";
import { Facts } from "../learning/facts";
import { GoogleConnection } from "../google/google-connection";
import { RunControls } from "../runner/run-controls";
import { ExecutorRegistry, type StepExecutor } from "../runner/step-executor";
import { ImapSmtpConnector } from "../mail/imap-smtp-connector";
import { type MailConnector } from "../mail/mail-connector";
import { Learning } from "../learning/learning";
import { Reflector } from "../learning/reflection";
import { CredentialVault } from "../secrets/credential-vault";
import { SecretsModule } from "../secrets/secrets.module";
import { AppFileStore } from "../steps/app-file-steps";
import { coreSteps } from "../steps/core-steps";
import { Triggers } from "../runner/triggers";
import { JobHandlers } from "./job-handlers";
import { SelfCheck } from "../health/self-check";
import { ProposalNotifier } from "./proposal-notifier";
import { MorningBrief, type TodaysEvents } from "./morning-brief";
import { WeeklyReview } from "./weekly-review";
import { listEvents } from "../steps/calendar-steps";

/** A message to the user on the Storm bot (M63: as saved in Settings → Telegram, looked up at each message). */
function notifier(integrations: Integrations): (message: string | TelegramMessage) => Promise<void> {
  return async (message) => {
    await sendTelegramMessage(() => integrations.telegram(), typeof message === "string" ? { text: message } : message);
  };
}

/** M63: the run limits of Settings → Runs & browser, for the user whose work it is. */
const limits = (integrations: Integrations) => (userId?: string) => integrations.runLimits(userId);

/** Today's events for the morning brief; none when Google was never connected. */
function calendarEvents(db: PrismaService, google: GoogleConnection): TodaysEvents {
  return async (userId, from, to) => {
    // M50-T8: the default Google account's primary calendar.
    if ((await googleAccounts.count(db.client, { userId })) === 0) return null;
    const events = await listEvents(google, { userId }, undefined, from, to, undefined, 20);
    return events.map((e) => ({
      title: e.summary ?? "(no title)",
      start: new Date(e.start?.dateTime ?? `${e.start?.date ?? ""}T00:00:00`),
      allDay: Boolean(e.start?.date && !e.start.dateTime),
      location: e.location ?? null,
    }));
  };
}

/** The implementations of the catalog's steps (the browser tests add test steps through ExecutorRegistry). */
export const STEP_EXECUTORS = Symbol("STEP_EXECUTORS");
/** M73-T6: the model the steps call (the browser tests' stand-in replaces it); the chat and the batches are separate. */
export const STEP_LLM = Symbol("STEP_LLM");
/** M73-T6: the mailbox the email steps read and send through (the browser tests' stand-in replaces it). */
export const MAIL_CONNECTOR = Symbol("MAIL_CONNECTOR");
/** M73-T6: how the steps reach Telegram's Bot API, a file sent with a command too (the browser tests' stand-in replaces it). */
export const TELEGRAM_FETCH = Symbol("TELEGRAM_FETCH");
const EVENT_SINK = Symbol("EVENT_SINK");

/**
 * The models (M62: Claude and the model servers of Settings → AI), looked up at each call. Without them, an LLM step
 * fails saying where to set them up, instead of the worker refusing to start. One set of clients per process.
 */
const llms = new WeakMap<Integrations, { client: LlmClient; chat: LlmChat; batches: LlmBatches }>();
function llmOf(integrations: Integrations): { client: LlmClient; chat: LlmChat; batches: LlmBatches } {
  let llm = llms.get(integrations);
  if (!llm) llms.set(integrations, (llm = llmOver(integrations)));
  return llm;
}

/** Recovers interrupted runs and syncs schedules before consuming jobs; stops the queue on shutdown. */
@Injectable()
class JobsLifecycle implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(
    private readonly handlers: JobHandlers,
    private readonly queue: JobQueue,
    private readonly browsers: BrowserPool,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.handlers.recover();
    await this.handlers.syncSchedules();
    await this.handlers.consume();
  }

  /** First shutdown phase: active jobs finish (or fail back to the queue) while the database is still open. */
  async onModuleDestroy(): Promise<void> {
    await this.queue.stop();
    await this.browsers.close();
  }
}

@Module({
  imports: [SecretsModule],
  providers: [
    {
      provide: JobQueue,
      inject: [SERVER_ENV],
      useFactory: (env: ServerEnv): Promise<JobQueue> => {
        const logger = new Logger("Queue");
        return JobQueue.start({
          connectionString: env.DATABASE_URL,
          role: "worker",
          onError: (error) => logger.error(error.message, error.stack),
        });
      },
    },
    { provide: StepCatalog, useFactory: (): StepCatalog => defaultCatalog() },
    // M62: Claude, the model servers and the embeddings of Settings → AI, their secrets opened.
    { provide: Integrations, inject: [PrismaService, KeyRing], useFactory: (db: PrismaService, keys: KeyRing) => new Integrations(db.client, keys) },
    {
      provide: ModelRouter,
      inject: [PrismaService, Integrations],
      useFactory: (db: PrismaService, integrations: Integrations) =>
        new ModelRouter(
          (userId, taskKey) => db.client.modelSetting.findUnique({ where: { userId_taskKey: { userId, taskKey } } }),
          (userId) => integrations.prefs(userId),
        ),
    },
    {
      provide: Learning,
      inject: [PrismaService, StepCatalog, Integrations],
      useFactory: (db: PrismaService, catalog: StepCatalog, integrations: Integrations) =>
        new Learning(db.client, catalog, embeddingsFrom((owner) => integrations.embeddings(owner))),
    },
    { provide: BrowserPool, useFactory: () => new BrowserPool() },
    { provide: ArtifactStore, inject: [SERVER_ENV], useFactory: (env: ServerEnv) => new ArtifactStore(env.ARTIFACTS_DIR) },
    {
      provide: SessionStore,
      inject: [PrismaService, KeyRing, CredentialVault],
      useFactory: (db: PrismaService, keys: KeyRing, vault: CredentialVault) => new SessionStore(db.client, keys, vault),
    },
    {
      provide: GoogleConnection,
      inject: [PrismaService, KeyRing, Integrations],
      useFactory: (db: PrismaService, keys: KeyRing, integrations: Integrations) =>
        new GoogleConnection(db.client, keys, { client: () => integrations.google() }),
    },
    {
      provide: LaterStarts,
      inject: [PrismaService, JobQueue],
      useFactory: (db: PrismaService, queue: JobQueue) => new LaterStarts(db.client, queue),
    },
    { provide: STEP_LLM, inject: [Integrations], useFactory: (integrations: Integrations): LlmClient => llmOf(integrations).client },
    { provide: MAIL_CONNECTOR, inject: [PrismaService, KeyRing], useFactory: (db: PrismaService, keys: KeyRing): MailConnector => new ImapSmtpConnector(db.client, keys) },
    { provide: TELEGRAM_FETCH, useValue: ((input, init) => fetch(input, init)) satisfies typeof fetch },
    {
      provide: STEP_EXECUTORS,
      inject: [
        PrismaService,
        SERVER_ENV,
        CredentialVault,
        ModelRouter,
        Learning,
        BrowserPool,
        SessionStore,
        ArtifactStore,
        GoogleConnection,
        LaterStarts,
        KeyRing,
        Integrations,
        STEP_LLM,
        MAIL_CONNECTOR,
        TELEGRAM_FETCH,
      ],
      useFactory: (
        db: PrismaService,
        env: ServerEnv,
        vault: CredentialVault,
        router: ModelRouter,
        learning: Learning,
        pool: BrowserPool,
        sessions: SessionStore,
        artifacts: ArtifactStore,
        google: GoogleConnection,
        later: LaterStarts,
        keys: KeyRing,
        integrations: Integrations,
        llm: LlmClient,
        mail: MailConnector,
        telegramFetch: typeof fetch,
      ): StepExecutor[] => {
        return coreSteps({
          google,
          later,
          appOrigin: env.APP_ORIGIN,
          browser: {
            prisma: db.client,
            pool,
            sessions,
            vault,
            artifacts,
            documents: new DocumentStore(env.DOCUMENTS_DIR),
            facts: new Facts(db.client),
            asker: new Asker(db.client, () => integrations.telegram(), env.APP_ORIGIN),
            notify: notifier(integrations),
            appOrigin: env.APP_ORIGIN,
          },
          llm,
          chat: llmOf(integrations).chat,
          downloadMaxMb: async (userId) => (await limits(integrations)(userId)).downloadMaxMb,
          appFiles: new AppFileStore(env.DOCUMENTS_DIR),
          router,
          telegram: () => integrations.telegram(),
          telegramBot: (botId, userId) => integrations.telegramBot(botId, userId),
          telegramFor: (appId, userId) => integrations.telegramFor(appId, userId),
          fetch: telegramFetch,
          mail,
          prisma: db.client,
          learning,
          vault,
          embeddings: embeddingsFrom((owner) => integrations.embeddings(owner)),
        });
      },
    },
    { provide: ExecutorRegistry, inject: [STEP_EXECUTORS], useFactory: (steps: StepExecutor[]) => new ExecutorRegistry(steps) },
    {
      provide: EVENT_SINK,
      inject: [PrismaService],
      useFactory: (db: PrismaService) => eventSink(db.client),
    },
    {
      provide: RunControls,
      inject: [PrismaService, SERVER_ENV, Integrations],
      useFactory: (db: PrismaService, env: ServerEnv, integrations: Integrations) =>
        new RunControls(db.client, { notify: notifier(integrations), appOrigin: env.APP_ORIGIN }),
    },
    {
      provide: TakeoverDesk,
      inject: [PrismaService, SERVER_ENV, EVENT_SINK, Integrations],
      useFactory: (db: PrismaService, env: ServerEnv, events: EventSink, integrations: Integrations) =>
        new TakeoverDesk(db.client, events, {
          timeoutMs: async (userId) => (await limits(integrations)(userId)).takeoverTimeoutMinutes * 60_000,
          appOrigin: env.APP_ORIGIN,
          notify: notifier(integrations),
        }),
    },
    {
      provide: PipelineRunner,
      inject: [PrismaService, StepCatalog, ExecutorRegistry, RunControls, EVENT_SINK, TakeoverDesk, JobQueue],
      useFactory: (
        db: PrismaService,
        catalog: StepCatalog,
        executors: ExecutorRegistry,
        controls: RunControls,
        events: EventSink,
        takeovers: TakeoverDesk,
        queue: JobQueue,
      ) => new PipelineRunner(db.client, catalog, executors, controls, events, takeovers, (event) => queue.enqueueEvent(event)),
    },
    {
      provide: Reflector,
      inject: [PrismaService, Integrations, StepCatalog, ModelRouter, RunControls, JobQueue, EVENT_SINK],
      useFactory: (
        db: PrismaService,
        integrations: Integrations,
        catalog: StepCatalog,
        router: ModelRouter,
        controls: RunControls,
        queue: JobQueue,
        events: EventSink,
      ) =>
        new Reflector(
          db.client,
          catalog,
          llmOf(integrations).batches,
          router,
          controls,
          (reflectionId, startAfter) => queue.pollReflection(reflectionId, startAfter),
          events,
        ),
    },
    {
      provide: JobHandlers,
      inject: [
        PrismaService,
        PipelineRunner,
        JobQueue,
        Learning,
        Reflector,
        TakeoverDesk,
        ArtifactStore,
        SERVER_ENV,
        KeyRing,
        LaterStarts,
        RunControls,
        GoogleConnection,
        CredentialVault,
        ModelRouter,
        Integrations,
        TELEGRAM_FETCH,
      ],
      useFactory: (
        db: PrismaService,
        runner: PipelineRunner,
        queue: JobQueue,
        learning: Learning,
        reflector: Reflector,
        takeovers: TakeoverDesk,
        artifacts: ArtifactStore,
        env: ServerEnv,
        keys: KeyRing,
        later: LaterStarts,
        controls: RunControls,
        google: GoogleConnection,
        vault: CredentialVault,
        router: ModelRouter,
        integrations: Integrations,
        telegramFetch: typeof fetch,
      ) =>
        new JobHandlers(
          db.client,
          runner,
          queue,
          learning,
          reflector,
          takeovers,
          { artifacts, days: async () => (await limits(integrations)()).artifactsRetentionDays, documentsDir: env.DOCUMENTS_DIR },
          {
            triggers: new Triggers(db.client, runner, queue, keys, later),
            notifier: new ProposalNotifier(db.client, () => integrations.telegram(), env.APP_ORIGIN),
            review: new WeeklyReview(db.client, controls, notifier(integrations), env.APP_ORIGIN),
            brief: new MorningBrief(db.client, notifier(integrations), calendarEvents(db, google), env.APP_ORIGIN),
            backfills: new TopicBackfills(
              db.client,
              new ImapSmtpConnector(db.client, keys),
              llmOf(integrations).batches,
              router,
              controls,
              (topicBackfillId, startAfter) => queue.enqueueBackfill(topicBackfillId, startAfter),
            ),
            selfCheck: new SelfCheck(
              db.client,
              keys,
              queue,
              { artifactsDir: env.ARTIFACTS_DIR, documentsDir: env.DOCUMENTS_DIR },
              { connections: { integrations, google, mail: new ImapSmtpConnector(db.client, keys), telegramFetch } },
            ),
          },
        ),
    },
    JobsLifecycle,
  ],
})
export class JobsModule {}
