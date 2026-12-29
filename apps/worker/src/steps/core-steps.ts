import { type PrismaClient } from "@realentity/storm-db";
import { type Embeddings, type EmbeddingsSource, type LlmChat, type LlmClient, type ModelRouter } from "@realentity/storm-llm";
import { type StepLearning } from "../learning/learning";
import { type GoogleConnection } from "../google/google-connection";
import { type MailConnector } from "../mail/mail-connector";
import { type LaterStarts } from "../runner/later";
import { type StepExecutor } from "../runner/step-executor";
import { type CredentialVault } from "../secrets/credential-vault";
import { BrowserAgentStep, BrowserSubmitStep } from "./agent-steps";
import { BrowserOpenStep, type BrowserDependencies } from "./browser-steps";
import { CalendarCreateStep, CalendarFindStep } from "./calendar-steps";
import { DedupeStep, FilterStep, SaveStep } from "./data-steps";
import { ReadStep } from "./entity-steps";
import { type AppFileStore, FileKeepStep } from "./app-file-steps";
import { HttpCheckStep, NetCheckStep, type CheckOptions } from "./check-steps";
import { DbQueryStep } from "./db-step";
import { DigestStep } from "./digest-step";
import { BrowserDownloadStep, BrowserUploadStep, FileReadStep } from "./file-steps";
import { emailSteps } from "./email-steps";
import { FillAndSubmitStep, MapFormStep, type FormDependencies } from "./form-steps";
import { HistoryStep } from "./history-step";
import { HttpFetchStep, HttpRequestStep, HttpSessionStep, type HttpFetchOptions } from "./http-steps";
import { AlertStep, MapStep } from "./map-alert-steps";
import { MapToStep } from "./map-to-step";
import { PageDataStep } from "./page-data-step";
import { FlowCancelStep, FlowLaterStep } from "./flow-steps";
import { ClassifyStep, ExtractStep, GenerateStep, ScoreStep, SummarizeStep } from "./llm-steps";
import { BrowserDetailsStep, BrowserExtractStep } from "./recipe-steps";
import { RecipeFallback } from "./recipe-fallback";
import { BrowserTeachStep, RecipeWriter } from "./teach-step";
import { TelegramStep, type TelegramSource } from "./telegram-step";
import { type TelegramConfig } from "@realentity/storm-shared";
import { type Setting } from "../runner/setting";
import { TopicApplyStep, TopicExtractStep } from "./topic-memory-steps";
import { TopicTidyStep } from "./topic-tidy-step";
import { DriveChangesStep, GitChangesStep, TopicAttachmentsStep, TopicIndexStep } from "./topic-source-steps";
import { GitHubClient } from "../sources/github";
import { DriveClient } from "../sources/drive";
import { TopicMatchStep } from "./topic-steps";

export interface CoreStepDependencies {
  llm: LlmClient;
  router: ModelRouter;
  /** M63: the Storm bot of Settings → Telegram, looked up at each message. */
  telegram: TelegramSource;
  /** M80: an App bot by its id (Settings → Telegram → Bots): a file sent to it is downloaded with its token. */
  telegramBot?: (botId: string, userId: string) => Promise<TelegramConfig>;
  /** M80: the bot an App's messages go through: its App bot while that is on, else the Storm bot. */
  telegramFor?: (appId: string, userId: string) => Promise<TelegramConfig>;
  fetch?: typeof fetch;
  mail: MailConnector;
  prisma: PrismaClient;
  /** Active rules and few-shot examples (docs/design.md §8); none in tests unless given. */
  learning?: StepLearning;
  /** Browser steps (docs/design.md §6); left out where no browser is needed. Forms also need the user's documents. */
  browser?: BrowserDependencies | FormDependencies;
  /** browser.agent's conversation with tools (docs/design.md §2.4); without it, no agent. */
  chat?: LlmChat;
  /** M63: the download limit (Settings → Runs & browser): browser.download and file.keep keep nothing larger. */
  downloadMaxMb?: Setting<number>;
  /** calendar.* (M14-T1); left out where there is no Google connection. */
  google?: GoogleConnection;
  /** APP_ORIGIN: the calendar's Reconnect button. */
  appOrigin?: string;
  /** flow.later and flow.cancel (M14-T3). */
  later?: LaterStarts;
  /** M46: an App's files (DOCUMENTS_DIR/app-files): file.keep, data.save's file fields, file.read's and llm.extract's files. */
  appFiles?: AppFileStore;
  /** http.check and net.check (M47); tests narrow the addresses and stand in for ping. */
  checks?: CheckOptions;
  /** http.fetch's and page.data's address checks and DNS; tests reach their local server through them. */
  http?: HttpFetchOptions;
  /** http.fetch's and http.request's API keys, db.query's connections (M29); without it, steps using {{cred:…}} fail. */
  vault?: CredentialVault;
  /** git.changes and topic.index (M43): GitHub's API; tests give one with a stand-in fetch. */
  github?: GitHubClient;
  /** drive.changes and topic.index's Drive files (M43-T2); by default through `google`. */
  drive?: DriveClient;
  /** topic.index's passage embeddings (M43-T3); without them passages are found by their words. */
  embeddings?: Embeddings | EmbeddingsSource | null;
}

/** Implementations of the catalog's steps (gates need none: the runner handles them). */
export function coreSteps(deps: CoreStepDependencies): StepExecutor[] {
  const telegram = new TelegramStep(deps.telegram, deps.fetch, deps.telegramFor);
  const drive = deps.drive ?? (deps.google ? new DriveClient(deps.google) : undefined);
  return [
    new DedupeStep(deps.prisma),
    new FilterStep(),
    new SaveStep(deps.prisma, deps.appFiles?.root, deps.vault),
    new ReadStep(deps.prisma, deps.vault),
    new HistoryStep(deps.prisma),
    new MapStep(),
    new MapToStep(deps.prisma),
    new AlertStep(deps.prisma),
    new HttpFetchStep(deps.prisma, deps.http, deps.vault),
    new HttpRequestStep(deps.http, deps.vault),
    new HttpSessionStep(deps.http, deps.vault),
    new HttpCheckStep(deps.checks),
    new NetCheckStep(deps.checks),
    new DbQueryStep(deps.vault),
    new PageDataStep(deps.http, deps.browser?.pool),
    new ClassifyStep(deps.llm, deps.router, deps.learning),
    new ScoreStep(deps.llm, deps.router, deps.learning),
    new GenerateStep(deps.llm, deps.router, deps.learning),
    new SummarizeStep(deps.llm, deps.router, deps.learning),
    deps.appFiles ? new ExtractStep(deps.llm, deps.router, deps.learning).withFiles(deps.prisma, deps.appFiles) : new ExtractStep(deps.llm, deps.router, deps.learning),
    ...(deps.appFiles
      ? [new FileKeepStep(deps.prisma, deps.appFiles, deps.mail, deps.browser?.artifacts, deps.downloadMaxMb, { config: deps.telegram, bot: deps.telegramBot, fetch: deps.fetch })]
      : []),
    // file.read without a browser: an App's files only (the browser's steps add documents and downloads).
    ...(deps.appFiles && !deps.browser ? [new FileReadStep(deps.prisma, undefined, undefined, deps.appFiles)] : []),
    new TopicMatchStep(deps.llm, deps.router, deps.learning, deps.prisma),
    new TopicExtractStep(deps.llm, deps.router, deps.learning, deps.prisma),
    new TopicApplyStep(deps.prisma),
    new TopicTidyStep(deps.llm, deps.router, deps.learning, deps.prisma),
    new GitChangesStep(deps.prisma, deps.github ?? new GitHubClient(deps.vault)),
    new DriveChangesStep(deps.prisma, drive),
    new TopicIndexStep(deps.prisma, deps.github ?? new GitHubClient(deps.vault), deps.embeddings ?? null, drive),
    new TopicAttachmentsStep(deps.prisma, deps.mail, deps.embeddings ?? null),
    ...(deps.google ? [new CalendarFindStep({ google: deps.google, appOrigin: deps.appOrigin }), new CalendarCreateStep({ google: deps.google, appOrigin: deps.appOrigin })] : []),
    ...(deps.later ? [new FlowLaterStep(deps.later), new FlowCancelStep(deps.later)] : []),
    telegram,
    new DigestStep(deps.prisma, telegram),
    ...emailSteps({
      mail: deps.mail,
      prisma: deps.prisma,
      llm: deps.llm,
      router: deps.router,
      learning: deps.learning,
      embeddings: deps.embeddings,
      appFiles: deps.appFiles,
    }),
    ...(deps.browser ? browserSteps(deps, deps.browser) : []),
    ...(deps.browser && "documents" in deps.browser
      ? [
          new MapFormStep(deps.browser, deps.llm, deps.router, deps.learning),
          new FillAndSubmitStep(deps.browser),
          new BrowserSubmitStep(deps.browser),
          new BrowserUploadStep(deps.browser),
        ]
      : []),
  ];
}

/** browser.open, extract, details and teach; the agent when there is a chat, which also gives extract its fallback (M11-T3). */
function browserSteps(deps: CoreStepDependencies, browser: BrowserDependencies | FormDependencies): StepExecutor[] {
  const agent = deps.chat ? new BrowserAgentStep({ ...browser, chat: deps.chat, router: deps.router }) : null;
  const fallback = agent ? new RecipeFallback(browser, agent, new RecipeWriter(deps.llm, deps.router)) : undefined;
  return [
    new BrowserOpenStep(browser),
    new BrowserExtractStep(browser, undefined, fallback),
    new BrowserDetailsStep(browser),
    new BrowserTeachStep(browser, deps.llm, deps.router),
    new BrowserDownloadStep(browser, deps.downloadMaxMb),
    new FileReadStep(browser.prisma, browser.artifacts, "documents" in browser ? browser.documents : undefined, deps.appFiles),
    ...(agent ? [agent] : []),
  ];
}
