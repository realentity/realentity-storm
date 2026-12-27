import "reflect-metadata";
import "source-map-support/register";
import { config } from "dotenv";
import { resolve } from "node:path";
import { removedEnvWarning, SHUTDOWN_SIGNALS, type ServerEnv } from "@realentity/storm-shared";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { SERVER_ENV } from "./config/server-env";
import { WorkerModule } from "./worker.module";

// One .env in the repository root is shared by api, worker and packages/db.
config({ path: resolve(__dirname, "../../../.env"), quiet: true });

/** Standalone Nest application: no HTTP server. */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks(SHUTDOWN_SIGNALS);
  const env = app.get<ServerEnv>(SERVER_ENV);
  Logger.log(`Storm worker started (${env.NODE_ENV})`, "Bootstrap");
  const removed = removedEnvWarning(process.env);
  if (removed) Logger.warn(removed, "Bootstrap");
}

bootstrap().catch((error: unknown) => {
  console.error("Worker failed to start", error);
  process.exit(1);
});
