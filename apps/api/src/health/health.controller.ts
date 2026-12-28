import { database } from "@realentity/storm-db";
import { JobQueue } from "@realentity/storm-queue";
import { type HealthView, type SelfCheckRequestView } from "@realentity/storm-shared";
import { Controller, Get, HttpCode, Post, ServiceUnavailableException } from "@nestjs/common";
import { SkipThrottle } from "@nestjs/throttler";
import { Public } from "../auth/public.decorator";
import { PrismaService } from "../database/prisma.service";
import { HealthChecks } from "./health-checks";
import { WorkerWatchdog, type WorkerState } from "./worker-watchdog";

@Controller("health")
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly watchdog: WorkerWatchdog,
    private readonly checks: HealthChecks,
    private readonly queue: JobQueue,
  ) {}

  /** The Health page (M26): the worker and what the server's jobs reported. */
  @Get("checks")
  checksView(): Promise<HealthView> {
    return this.checks.view();
  }

  /**
   * M79-T3: Check now: the worker runs the self-check (after the one running, if one is); the page polls the checks until
   * its rows are newer than `requestedAt`.
   */
  @Post("self-check")
  @HttpCode(202)
  async checkNow(): Promise<SelfCheckRequestView> {
    const requestedAt = new Date();
    await this.queue.requestSelfCheck();
    return { requestedAt: requestedAt.toISOString() };
  }

  @Public()
  @SkipThrottle()
  @Get()
  /** The api and its database (the container health check); the worker's state as last checked, for information. */
  async check(): Promise<{ status: "ok"; worker: WorkerState }> {
    try {
      await database.ping(this.prisma.client);
    } catch {
      throw new ServiceUnavailableException("database unreachable");
    }
    return { status: "ok", worker: this.watchdog.current };
  }
}
