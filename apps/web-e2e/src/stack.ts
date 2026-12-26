import "reflect-metadata";
import { KeyRing, sealIntegration } from "@realentity/storm-crypto";
import { createPrismaConnection } from "@realentity/storm-db";
import { defaultCatalog, StepCatalog } from "@realentity/storm-steps";
import { DatabasePreparer, TEST_TIME_ZONE, TestEnvironment, TestInfrastructure } from "@realentity/storm-testing";
import { type INestApplication, type INestApplicationContext, type Type } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { argon2id, hash } from "argon2";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { authenticator } from "otplib";
import { TEST_BUILDER_LLM } from "./test-builder";
import { TEST_STEP_LLM } from "./test-llm";
import { testMailConnector } from "./test-mail";
import { TEST_TELEGRAM_FETCH } from "./test-telegram";
import { TEST_EXECUTORS, TEST_STEPS } from "./test-steps";

export const API_PORT = 3199;
export const WEB_PORT = 5179;
export const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;
export const PASSWORD = "e2e correct horse battery staple";
/** The made-up token the health reports come with (the Health page's test sends some). */
export const HEALTH_TOKEN = "e2e-health-reports-made-up-for-the-tests-only";
export const STORAGE_STATE = resolve(__dirname, "../.auth/state.json");
/** Read by the tests (they run in other processes): the login test needs the TOTP secret. */
export const STACK_ENV = { totpSecret: "E2E_TOTP_SECRET" } as const;

const APPS = resolve(__dirname, "../..");

interface Stack {
  infrastructure: TestInfrastructure;
  api: INestApplication;
  worker: INestApplicationContext;
}

/** The compiled apps (dist), so Nest gets its decorator metadata; started with the test steps added. */
async function dist<T>(path: string): Promise<T> {
  return (await import(resolve(APPS, path))) as T;
}

/**
 * pg-boss is ESM only; the compiled apps require it. On Node 22, a require of an ES module from inside Playwright's
 * loader fails ("not been linked"), so it is imported first, from where the queue package finds it.
 */
async function importEsmOnly(): Promise<void> {
  await import(pathToFileURL(require.resolve("pg-boss", { paths: [resolve(APPS, "../packages/queue")] })).href);
}

/**
 * PostgreSQL (Testcontainers, or E2E_INFRA=local), migrated and seeded; the api on API_PORT and the worker, both
 * in this process; and a signed-in session saved as Playwright storage state (logins would use up TOTP codes).
 */
export async function startStack(): Promise<Stack> {
  // The api and the worker run in this process: in the browser's zone (playwright.config.ts), whatever the machine's.
  process.env.TZ = TEST_TIME_ZONE;
  const infrastructure = TestInfrastructure.fromEnvironment();
  const databaseUrl = await infrastructure.start();
  try {
    TestEnvironment.apply(databaseUrl);
    process.env.API_HOST = "127.0.0.1";
    process.env.API_PORT = String(API_PORT);
    // Uploads (Profile → Documents) go to a folder of this run's own.
    process.env.DOCUMENTS_DIR = await mkdtemp(join(tmpdir(), "storm-e2e-documents-"));
    process.env.APP_ADMIN_PASSWORD_HASH = await hash(PASSWORD, { type: argon2id });
    process.env.APP_TOTP_SECRET = authenticator.generateSecret();
    // M73-T5: the live view's passwords (made up; no VNC server runs), so it says which one the browser gets.
    process.env.VNC_PASSWORD = "e2e-full-control";
    process.env.VNC_VIEW_PASSWORD = "e2e-view-only";
    // M73-T5: what the server's own jobs send their health reports with (made up).
    process.env.HEALTH_REPORT_TOKEN = HEALTH_TOKEN;
    process.env[STACK_ENV.totpSecret] = process.env.APP_TOTP_SECRET;
    await new DatabasePreparer().prepare(databaseUrl);
    await withClaude();

    const catalog = defaultCatalog().with(...TEST_STEPS);
    await importEsmOnly();
    const { AppModule } = await dist<{ AppModule: Type }>("api/dist/app.module.js");
    const { configureApp } = await dist<{ configureApp: (app: INestApplication) => void }>("api/dist/bootstrap.js");
    const { BUILDER_LLM } = await dist<{ BUILDER_LLM: symbol }>("api/dist/builder/builder.service.js");
    const { TELEGRAM_FETCH } = await dist<{ TELEGRAM_FETCH: symbol }>("api/dist/telegram/telegram-notices.js");
    const apiModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(StepCatalog)
      .useValue(catalog)
      .overrideProvider(BUILDER_LLM)
      .useValue(TEST_BUILDER_LLM)
      .overrideProvider(TELEGRAM_FETCH)
      .useValue(TEST_TELEGRAM_FETCH)
      .compile();
    const api = apiModule.createNestApplication({ rawBody: true });
    configureApp(api);
    await api.listen(API_PORT, "127.0.0.1");

    const { WorkerModule } = await dist<{ WorkerModule: Type }>("worker/dist/worker.module.js");
    const { STEP_EXECUTORS, STEP_LLM, MAIL_CONNECTOR, TELEGRAM_FETCH: WORKER_TELEGRAM_FETCH } = await dist<{
      STEP_EXECUTORS: symbol;
      STEP_LLM: symbol;
      MAIL_CONNECTOR: symbol;
      TELEGRAM_FETCH: symbol;
    }>("worker/dist/jobs/jobs.module.js");
    const { ExecutorRegistry } = await dist<{ ExecutorRegistry: new (executors: unknown[]) => unknown }>(
      "worker/dist/runner/step-executor.js",
    );
    const { PrismaService } = await dist<{ PrismaService: Type }>("worker/dist/database/prisma.service.js");
    const { DigestStep } = await dist<{ DigestStep: new (prisma: unknown, telegram: unknown) => { type: string } }>("worker/dist/steps/digest-step.js");
    const worker = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(StepCatalog)
      .useValue(catalog)
      .overrideProvider(STEP_LLM)
      .useValue(TEST_STEP_LLM)
      .overrideProvider(MAIL_CONNECTOR)
      .useFactory({ inject: [PrismaService], factory: (db: { client: { emailAccount: unknown } }) => testMailConnector(db.client) })
      .overrideProvider(WORKER_TELEGRAM_FETCH)
      .useValue(TEST_TELEGRAM_FETCH)
      .overrideProvider(ExecutorRegistry)
      .useFactory({
        inject: [STEP_EXECUTORS, PrismaService],
        factory: (core: { type: string }[], db: { client: unknown }) => {
          // notify.digest sends through the stand-in for notify.telegram, as the worker's own sends through its.
          const telegram = TEST_EXECUTORS.find((e) => e.type === "notify.telegram");
          const standIns = [...TEST_EXECUTORS, new DigestStep(db.client, telegram)];
          const types = new Set(standIns.map((e) => e.type));
          return new ExecutorRegistry([...core.filter((e) => !types.has(e.type)), ...standIns]);
        },
      })
      .compile();
    await worker.init();

    await saveSession(api);
    return { infrastructure, api, worker };
  } catch (error) {
    await infrastructure.stop();
    throw error;
  }
}

export async function stopStack(stack: Stack): Promise<void> {
  await stack.worker.close();
  await stack.api.close();
  await stack.infrastructure.stop();
}

/** A session for the seeded user, as the browser would hold it after signing in. */
async function saveSession(api: INestApplication): Promise<void> {
  const { SessionService } = await dist<{ SessionService: Type }>("api/dist/auth/session.service.js");
  const { createPrismaConnection } = await import("@realentity/storm-db");
  const db = createPrismaConnection();
  const user = await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } });
  await db.close();
  const sessions = api.get<{ create(userId: string, meta: object): Promise<{ token: string; expiresAt: Date }> }>(SessionService);
  const { token, expiresAt } = await sessions.create(user.userId, { userAgent: "playwright" });
  const state = {
    cookies: [
      {
        name: "storm_session",
        value: token,
        domain: "127.0.0.1",
        path: "/",
        expires: Math.floor(expiresAt.getTime() / 1000),
        httpOnly: true,
        secure: false,
        sameSite: "Strict",
      },
    ],
    origins: [],
  };
  await mkdir(dirname(STORAGE_STATE), { recursive: true });
  await writeFile(STORAGE_STATE, JSON.stringify(state, null, 2));
}

/** M62: Claude set up in Settings → AI for the scripted builder (a made-up key it never sends anywhere). */
async function withClaude(): Promise<void> {
  const db = createPrismaConnection();
  try {
    const user = await db.client.user.findFirstOrThrow({ orderBy: { dateCreated: "asc" } });
    const integrationId = "00000000-0000-4000-8000-00000000c1a0";
    await db.client.integration.create({
      data: { integrationId, userId: user.userId, kind: "CLAUDE", name: "Claude", secretHint: "…-key", ...sealIntegration(KeyRing.fromEnv(process.env), integrationId, "sk-ant-test-not-a-real-key") },
    });
  } finally {
    await db.close();
  }
}
