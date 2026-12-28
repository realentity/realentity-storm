import { Integrations, type HealthCheck } from "@realentity/storm-db";
import { sendTelegram, type HealthCheckView, type HealthReport, type HealthView } from "@realentity/storm-shared";
import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { WorkerWatchdog } from "./worker-watchdog";

const HOUR_MS = 60 * 60 * 1000;
const CHECK_MS = 10 * 60_000;

/**
 * The host's jobs, watched (M26, docs/design.md §13): each reports its result (POST /hooks/health); a failed report, or a
 * job that stops reporting, is told on Telegram once, and once again when it is fine. The worker has its watchdog.
 * M79: the worker's self-check writes its rows here too (source SELF): a ❌ is told once, those of one evaluation in one
 * message; a ⚠️ and a row fine again are only shown on the Health page.
 */
@Injectable()
export class HealthChecks implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(HealthChecks.name);
  private timer: NodeJS.Timeout | null = null;
  /** Replaceable in tests. */
  alert: (text: string) => Promise<void>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly watchdog: WorkerWatchdog,
    integrations: Integrations,
  ) {
    // M63: the Storm bot of Settings → Telegram, looked up at each alert.
    this.alert = (text) => sendTelegram(() => integrations.telegram(), text);
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.evaluate().catch((error: Error) => this.logger.warn(error.message)), CHECK_MS);
    this.timer.unref();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async report(report: Required<HealthReport>, now = new Date()): Promise<void> {
    const data = { ok: report.ok, detail: report.detail, reportedAt: now, maxAgeHours: report.maxAgeHours };
    await this.prisma.client.healthCheck.upsert({ where: { name: report.name }, create: { name: report.name, ...data }, update: data });
    await this.evaluate(now);
  }

  /** Tells each check whose state changed since it was last told. */
  async evaluate(now = new Date()): Promise<void> {
    const selfFailed: string[] = [];
    for (const check of await this.prisma.client.healthCheck.findMany({ orderBy: { name: "asc" } })) {
      const view = viewOf(check, now);
      if (view.problem === check.toldProblem) continue;
      // Claimed first, so two evaluations at once tell it once.
      const claimed = await this.prisma.client.healthCheck.updateMany({
        where: { name: check.name, toldProblem: check.toldProblem },
        data: { toldProblem: view.problem, toldAt: now },
      });
      if (claimed.count === 0) continue;
      if (check.source === "SELF") {
        if (view.problem) selfFailed.push(view.stale ? `${check.name}: not checked since ${utc(check.reportedAt)}` : selfLine(check));
        continue;
      }
      const text = view.problem
        ? `⚠️ Storm: ${check.name}: ${view.stale ? `no report since ${utc(check.reportedAt)} (expected every ${check.maxAgeHours} h)` : check.detail || "failed"}`
        : `✅ Storm: ${check.name} is fine again${check.detail ? `: ${check.detail}` : ""}`;
      await this.send(text);
    }
    if (selfFailed.length > 0) await this.send(`❌ Storm's self-check:\n${selfFailed.map((line) => `• ${line}`).join("\n")}`);
  }

  private async send(text: string): Promise<void> {
    await this.alert(text).catch((error: Error) => this.logger.warn(`Alert not sent: ${error.message}`));
  }

  async view(now = new Date()): Promise<HealthView> {
    const [checks, heartbeat] = await Promise.all([
      this.prisma.client.healthCheck.findMany({ orderBy: { name: "asc" } }),
      this.prisma.client.serviceHeartbeat.findUnique({ where: { service: "worker" } }),
    ]);
    return {
      worker: { state: this.watchdog.stateAt(heartbeat, now), lastSeenAt: heartbeat?.lastSeenAt.toISOString() ?? null },
      checks: checks.filter((check) => check.source === "HOST").map((check) => viewOf(check, now)),
      self: checks.filter((check) => check.source === "SELF").map((check) => viewOf(check, now)),
    };
  }
}

function viewOf(check: HealthCheck, now: Date): HealthCheckView {
  const stale = now.getTime() - check.reportedAt.getTime() > check.maxAgeHours * HOUR_MS;
  return {
    name: check.name,
    ok: check.ok,
    warning: check.warning,
    detail: check.detail,
    advice: check.advice,
    reportedAt: check.reportedAt.toISOString(),
    maxAgeHours: check.maxAgeHours,
    stale,
    problem: stale || !check.ok,
  };
}

/** A self-check's ❌ as one line of the message: what was found, and what to do. */
function selfLine(check: HealthCheck): string {
  return `${check.name}: ${check.detail}${check.advice ? `. ${check.advice}` : ""}`;
}

function utc(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
