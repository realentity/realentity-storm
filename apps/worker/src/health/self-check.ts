import { type KeyRing } from "@realentity/storm-crypto";
import { database, NEWEST_MIGRATION, type PrismaClient } from "@realentity/storm-db";
import { QUEUE_DEFINITIONS, QUEUES, type JobQueue } from "@realentity/storm-queue";
import { blankSecrets, defaultTimeZone, type SelfCheckResult } from "@realentity/storm-shared";
import { Logger } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { wantedSchedules } from "../jobs/job-handlers";
import { checkCredentials } from "../secrets/credential-check";
import { connectionChecks, type Check, type SelfCheckConnections } from "./connection-checks";

/** A self-check row older than this is a problem itself: two runs (every 6 hours) missed. */
export const SELF_CHECK_MAX_AGE_HOURS = 13;
/** How long one check may take: one that doesn't answer doesn't hold the others. */
export const CHECK_TIMEOUT_MS = 10_000;
/** The database's clock and the worker's further apart than this are worth a look. */
export const CLOCK_DRIFT_MS = 60_000;
/** A job ready to run that no worker took for this long is worth a look. */
export const WAITING_TOO_LONG_MS = 30 * 60_000;
/** A flow.later start this late is worth a look. */
export const LATE_START_MS = 15 * 60_000;
/** The schedules Storm itself keeps in pg-boss (no key), besides the pipelines'. */
export const SYSTEM_SCHEDULES: readonly string[] = [QUEUES.reflection, QUEUES.maintenance, QUEUES.weeklyReview, QUEUES.morningBrief, QUEUES.selfCheck];

const DAY_MS = 24 * 60 * 60_000;

export interface SelfCheckFolders {
  artifactsDir: string;
  documentsDir: string;
}

export interface SelfCheckOptions {
  /** Storm's version as its package says; read from the worker's package.json when left out. */
  version?: string;
  /** The schedules without a key Storm keeps (tests start fewer). */
  systemSchedules?: readonly string[];
  timeoutMs?: number;
  /** M79-T2: the outside services, checked one by one; without them, only the server's own checks run. */
  connections?: SelfCheckConnections;
}

/**
 * M79 (notes: self-check): is Storm set up right, and can it reach what it needs? The worker runs it (it holds the
 * secrets): every 6 hours, at its start and from the Health page's Check now. One row per thing checked goes into
 * HealthChecks (source SELF), where the api tells a ❌ on Telegram. Nothing is sent and no value is kept: names and counts.
 */
export class SelfCheck {
  private readonly logger = new Logger(SelfCheck.name);
  private readonly version: string;
  private readonly systemSchedules: readonly string[];
  private readonly timeoutMs: number;
  private readonly connections: SelfCheckConnections | undefined;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly keys: KeyRing,
    private readonly queue: JobQueue,
    private readonly folders: SelfCheckFolders,
    options: SelfCheckOptions = {},
  ) {
    this.version = options.version ?? packageVersion();
    this.systemSchedules = options.systemSchedules ?? SYSTEM_SCHEDULES;
    this.timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
    this.connections = options.connections;
  }

  /** Every check, each within its time limit; the rows written, those of things no longer there removed. */
  async run(now = new Date()): Promise<SelfCheckResult[]> {
    const results: SelfCheckResult[] = [];
    for (const check of [...this.checks(), ...(await this.connectionChecks())]) {
      results.push(...(await this.within(check, now)));
    }
    await this.save(results, now);
    const failed = results.filter((r) => r.level === "failed").length;
    this.logger.log(`Self-check: ${results.length} checked, ${failed} failed`);
    return results;
  }

  private checks(): Check[] {
    return [
      { name: "Version and database", run: () => this.versionAndDatabase() },
      { name: "Time", run: () => this.time() },
      { name: "Data folders", run: () => this.dataFolders() },
      { name: "Queue", run: (now) => this.jobs(now) },
      { name: "Schedules", run: (now) => this.schedules(now) },
      { name: "Secrets", run: () => this.secrets() },
    ];
  }

  /** M79-T2: one check per connection set up; listing them failing is a row of its own. */
  private async connectionChecks(): Promise<Check[]> {
    const connections = this.connections;
    if (!connections) return [];
    try {
      return await connectionChecks(this.prisma, this.keys, connections, this.timeoutMs);
    } catch (error) {
      const message = blankSecrets(error instanceof Error ? error.message : String(error));
      return [{ name: "Connections", run: () => Promise.reject(new Error(message)) }];
    }
  }

  private async within(check: Check, now: Date): Promise<SelfCheckResult[]> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`didn't answer in ${Math.round(this.timeoutMs / 1000)} s`)), this.timeoutMs);
    });
    try {
      return await Promise.race([check.run(now), late]);
    } catch (error) {
      const message = blankSecrets(error instanceof Error ? error.message : String(error));
      return [{ name: check.name, level: "failed", detail: `The check failed: ${message}`, advice: "The worker's log has more: ./docker/storm logs worker" }];
    } finally {
      clearTimeout(timer);
    }
  }

  private async save(results: SelfCheckResult[], now: Date): Promise<void> {
    for (const result of results) {
      const data = {
        source: "SELF" as const,
        ok: result.level !== "failed",
        warning: result.level === "warning",
        detail: result.detail,
        advice: result.level === "ok" ? "" : (result.advice ?? ""),
        reportedAt: now,
        maxAgeHours: SELF_CHECK_MAX_AGE_HOURS,
      };
      await this.prisma.healthCheck.upsert({ where: { name: result.name }, create: { name: result.name, ...data }, update: data });
    }
    // A thing that is no longer there (an account removed) has no row any more.
    await this.prisma.healthCheck.deleteMany({ where: { source: "SELF", name: { notIn: results.map((r) => r.name) } } });
  }

  /** The version, and the database migrated to what this version has: no fewer, no more, none failed. */
  private async versionAndDatabase(): Promise<SelfCheckResult[]> {
    const name = "Version and database";
    const applied = await database.migrations(this.prisma);
    const unfinished = applied.filter((m) => !m.finishedAt && !m.rolledBackAt).map((m) => m.name);
    if (unfinished.length > 0) {
      return [{ name, level: "failed", detail: `Storm ${this.version}: migration ${unfinished.join(", ")} didn't finish`, advice: "See what it said: ./docker/storm logs migrate" }];
    }
    const done = applied.filter((m) => m.finishedAt && !m.rolledBackAt).map((m) => m.name);
    if (!done.includes(NEWEST_MIGRATION)) {
      return [
        {
          name,
          level: "failed",
          detail: `Storm ${this.version}: the database hasn't had its newest migration (${NEWEST_MIGRATION})`,
          advice: "Run the migrations: ./docker/storm up runs them before the api and the worker start",
        },
      ];
    }
    const newer = done.slice(done.indexOf(NEWEST_MIGRATION) + 1);
    if (newer.length > 0) {
      return [
        {
          name,
          level: "warning",
          detail: `Storm ${this.version} on a database of a newer Storm (${newer.length} migration${newer.length === 1 ? "" : "s"} it doesn't know)`,
          advice: "Deploy the newest Storm: an older one may not read what a newer one wrote",
        },
      ];
    }
    return [{ name, level: "ok", detail: `Storm ${this.version}, the database migrated (${NEWEST_MIGRATION})` }];
  }

  /** The time zone Storm uses, and the database's clock against the worker's. */
  private async time(): Promise<SelfCheckResult[]> {
    const zone = defaultTimeZone();
    const asked = process.env.TZ;
    const started = Date.now();
    const theirs = (await database.now(this.prisma)).getTime();
    // The query's own time halved: what the database read is from its middle.
    const drift = Math.abs(theirs - (started + (Date.now() - started) / 2));
    const seconds = Math.round(drift / 1000);
    if (asked && asked !== zone) {
      return [{ name: "Time", level: "warning", detail: `TZ is "${asked}", not a time zone: Storm uses ${zone}`, advice: "Set TZ in .env to a time zone such as Europe/Sofia, then restart" }];
    }
    if (drift > CLOCK_DRIFT_MS) {
      return [
        {
          name: "Time",
          level: "warning",
          detail: `${zone}; the database's clock is ${seconds} s off the worker's`,
          advice: "Schedules and dates follow the worker's clock: set the server's clock (NTP, timedatectl)",
        },
      ];
    }
    return [{ name: "Time", level: "ok", detail: `${zone}; the clocks agree` }];
  }

  /**
   * Each data folder as the worker uses it. The ones it writes take a file: one written and removed (a folder not there
   * yet made first, as Storm's stores do). The documents it only reads: under Docker they are mounted read-only to the
   * worker (the api writes them), so a write there would fail although all is well.
   */
  private async dataFolders(): Promise<SelfCheckResult[]> {
    const written: [string, string][] = [["run files", this.folders.artifactsDir]];
    const appFiles = join(this.folders.documentsDir, "app-files");
    // Made at the first App file outside Docker; a folder of its own under Docker (./docker/storm up refuses without it).
    if (await exists(appFiles)) written.push(["App files", appFiles]);
    const refused: string[] = [];
    for (const [label, dir] of written) {
      const probe = join(dir, `.self-check-${randomUUID()}`);
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(probe, "");
        await rm(probe, { force: true });
      } catch {
        refused.push(`Can't write to ${label} (${dir})`);
      }
    }
    // Made by the api at the first upload outside Docker: not there yet is fine.
    const documents = this.folders.documentsDir;
    const readsDocuments = await exists(documents);
    if (readsDocuments) {
      try {
        await readdir(documents);
      } catch {
        refused.push(`Can't read documents (${documents})`);
      }
    }
    if (refused.length > 0) {
      return [
        {
          name: "Data folders",
          level: "failed",
          detail: refused.join("; "),
          advice: "The folder must exist and belong to the containers' user (uid 1000): docs/self-hosting.md",
        },
      ];
    }
    const detail = `${written.map(([label]) => label).join(", ")}: writable${readsDocuments ? "; documents: readable" : ""}`;
    return [{ name: "Data folders", level: "ok", detail }];
  }

  /** Jobs that failed in the last day, and jobs ready to run that no worker took. */
  private async jobs(now: Date): Promise<SelfCheckResult[]> {
    const failed: string[] = [];
    const waiting: string[] = [];
    for (const { name } of QUEUE_DEFINITIONS) {
      const gone = (await this.queue.boss.findJobs(name, { where: { state: "failed" } })).filter(
        (job) => job.completedOn && now.getTime() - job.completedOn.getTime() < DAY_MS,
      ).length;
      if (gone > 0) failed.push(`${name} ${gone}`);
      const stuck = (await this.queue.boss.findJobs(name, { where: { state: "created" } })).filter(
        (job) => now.getTime() - job.startAfter.getTime() > WAITING_TOO_LONG_MS,
      ).length;
      if (stuck > 0) waiting.push(`${name} ${stuck}`);
    }
    if (failed.length === 0 && waiting.length === 0) {
      return [{ name: "Queue", level: "ok", detail: "No job failed in the last 24 hours; none waiting" }];
    }
    const parts = [
      ...(failed.length > 0 ? [`failed in the last 24 hours: ${failed.join(", ")}`] : []),
      ...(waiting.length > 0 ? [`waiting over ${WAITING_TOO_LONG_MS / 60_000} minutes: ${waiting.join(", ")}`] : []),
    ];
    return [
      {
        name: "Queue",
        level: "warning",
        detail: `Jobs ${parts.join("; ")}`,
        advice: "History shows the runs; the worker's log says why a job failed: ./docker/storm logs worker",
      },
    ];
  }

  /** Storm's own schedules and the pipelines' are in pg-boss; no flow.later start is overdue. */
  private async schedules(now: Date): Promise<SelfCheckResult[]> {
    const held = await this.queue.boss.getSchedules();
    const missingSystem = this.systemSchedules.filter((name) => !held.some((s) => s.name === name && !s.key));
    const wanted = await wantedSchedules(this.prisma);
    const heldPipelines = new Set(held.filter((s) => s.name === QUEUES.trigger).map((s) => s.key));
    const missingPipelines = [...wanted.keys()].filter((id) => !heldPipelines.has(id)).length;
    const extraPipelines = [...heldPipelines].filter((id) => !wanted.has(id)).length;
    const late = await this.prisma.scheduledStart.count({ where: { status: "PENDING", fireAt: { lt: new Date(now.getTime() - LATE_START_MS) } } });

    const problems = [
      ...(missingSystem.length > 0 ? [`Storm's own not set: ${missingSystem.join(", ")}`] : []),
      ...(missingPipelines > 0 ? [`${missingPipelines} pipeline schedule${missingPipelines === 1 ? "" : "s"} not set`] : []),
      ...(extraPipelines > 0 ? [`${extraPipelines} set for a pipeline that is off or has none`] : []),
      ...(late > 0 ? [`${late} later start${late === 1 ? "" : "s"} (flow.later) over ${LATE_START_MS / 60_000} minutes late`] : []),
    ];
    if (problems.length === 0) {
      return [{ name: "Schedules", level: "ok", detail: `Storm's own and ${wanted.size} pipeline schedule${wanted.size === 1 ? "" : "s"} set; no later start overdue` }];
    }
    return [
      {
        name: "Schedules",
        level: "warning",
        detail: problems.join("; "),
        advice: "The worker sets the schedules again when it starts (./docker/storm restart worker); its log says what failed",
      },
    ];
  }

  /** Every credential, email account, Google account and encrypted field opens with this key. */
  private async secrets(): Promise<SelfCheckResult[]> {
    const result = await checkCredentials(this.prisma, this.keys);
    if (result.failed.length > 0) {
      return [
        {
          name: "Secrets",
          level: "failed",
          detail: `${result.failed.length} don't open with this key: ${namesOf(result.failed.map((f) => f.name))}`,
          advice: "ENCRYPTION_KEY in .env isn't the key they were sealed with: put back the one they were saved with (docs/self-hosting.md)",
        },
      ];
    }
    return [{ name: "Secrets", level: "ok", detail: result.ok.length === 0 ? "None stored yet" : `All open with this key: ${namesOf(result.ok)}` }];
  }
}

/** Names for a row: the first 20, then how many more. */
function namesOf(names: string[]): string {
  const shown = names.slice(0, 20).join(", ");
  return names.length > 20 ? `${shown} and ${names.length - 20} more` : shown;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The worker's package version (in Docker, /app/package.json; else apps/worker/package.json). */
function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8")) as { version?: string }).version ?? "unknown";
  } catch {
    return "unknown";
  }
}
