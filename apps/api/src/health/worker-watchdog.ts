import { Integrations } from "@realentity/storm-db";
import { sendTelegram } from "@realentity/storm-shared";
import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";

export type WorkerState = "up" | "down" | "unknown";

/** The worker beats every 30 s; this long without one means it is down (or hung). */
export const STALE_MS = 3 * 60_000;
const CHECK_MS = 60_000;

/**
 * Watches the worker's heartbeat (docs/design.md §13, M5-T6) and tells the user on Telegram when it goes down and when
 * it is back, once per change. Right after the api starts, a missing heartbeat is "unknown" for a grace period.
 */
@Injectable()
export class WorkerWatchdog implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger("WorkerWatchdog");
  private readonly startedAt = Date.now();
  private state: WorkerState = "unknown";
  private timer: NodeJS.Timeout | null = null;
  /** Replaceable in tests. */
  alert: (text: string) => Promise<void>;

  constructor(
    private readonly prisma: PrismaService,
    integrations: Integrations,
  ) {
    // M63: the Storm bot of Settings → Telegram, looked up at each alert.
    this.alert = (text) => sendTelegram(() => integrations.telegram(), text);
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.check().catch((error: Error) => this.logger.warn(error.message)), CHECK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** The worker's state now, alerting on a change. */
  async check(now = new Date()): Promise<WorkerState> {
    const heartbeat = await this.prisma.client.serviceHeartbeat.findUnique({ where: { service: "worker" } });
    const next = this.stateAt(heartbeat, now);

    const previous = this.state;
    this.state = next;
    if (next === "down" && previous !== "down") {
      const since = heartbeat ? `last seen ${heartbeat.lastSeenAt.toISOString().replace("T", " ").slice(0, 16)} UTC` : "it hasn't started";
      await this.notify(`⚠️ Storm: the worker is down (${since}). Scheduled runs and approvals wait until it is back.`);
    } else if (next === "up" && previous === "down") {
      await this.notify("✅ Storm: the worker is back.");
    }
    return next;
  }

  get current(): WorkerState {
    return this.state;
  }

  /**
   * M73-T5: the state a heartbeat says, now, without alerting (check() does, once a minute): for the Health page, which
   * otherwise said "not known yet" for a minute after a start, and could be a minute behind.
   */
  stateAt(heartbeat: { lastSeenAt: Date } | null, now = new Date()): WorkerState {
    const fresh = heartbeat !== null && now.getTime() - heartbeat.lastSeenAt.getTime() < STALE_MS;
    const graceOver = now.getTime() - this.startedAt >= STALE_MS;
    return fresh ? "up" : graceOver ? "down" : "unknown";
  }

  private async notify(text: string): Promise<void> {
    await this.alert(text).catch((error: Error) => this.logger.warn(`Alert not sent: ${error.message}`));
  }
}
