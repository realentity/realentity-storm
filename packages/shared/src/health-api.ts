import { z } from "zod";

/** A report from one of the server's own jobs (M26): POST /hooks/health with the x-storm-health-token header. */
export const HealthReportSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9-]{1,40}$/, "lowercase letters, digits and -, e.g. backup"),
    ok: z.boolean(),
    detail: z.string().max(2000).default(""),
    /** A report older than this is a problem itself: the job stopped running. */
    maxAgeHours: z.number().int().min(1).max(24 * 45).default(26),
  })
  .strict();
export type HealthReport = z.input<typeof HealthReportSchema>;

export interface HealthCheckView {
  name: string;
  ok: boolean;
  /** M79: ok, but worth a look (⚠️); only the self-check's rows have it. */
  warning: boolean;
  detail: string;
  /** M79: what to do about it, when it isn't fine; empty otherwise. */
  advice: string;
  reportedAt: string;
  maxAgeHours: number;
  /** No report for longer than maxAgeHours. */
  stale: boolean;
  problem: boolean;
}

export interface HealthView {
  worker: { state: "up" | "down" | "unknown"; lastSeenAt: string | null };
  /** What the server's jobs reported (POST /hooks/health). */
  checks: HealthCheckView[];
  /** M79: the worker's self-check, one row per thing it checks. */
  self: HealthCheckView[];
}

/** M79-T3: Check now asked the worker for a self-check: its rows reported at or after this are the new ones. */
export interface SelfCheckRequestView {
  requestedAt: string;
}

/** M79: how a self-check's result reads: ✅ fine, ⚠️ worth a look, ❌ wrong. */
export type SelfCheckLevel = "ok" | "warning" | "failed";

/** M79: one thing the self-check checked; `name` is shown as it is, and is the row's key. */
export interface SelfCheckResult {
  name: string;
  level: SelfCheckLevel;
  /** What was found: names and counts, never a value. */
  detail: string;
  /** What to do, when it isn't fine. */
  advice?: string;
}
