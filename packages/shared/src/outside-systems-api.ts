import { z } from "zod";
import { type ReadFailureKind } from "./read-failure";

/** M75-T4: what an outside system is, by how it is reached: a URL's scheme and host. */
export type OutsideSystemKind = "api" | "database" | "mail" | "google" | "telegram";

/** An outside system by its connection (`https://api.example.com`, `postgres://db.example.com:5432/app`). */
export function outsideSystemKind(connection: string): OutsideSystemKind {
  if (/^postgres(ql)?:/i.test(connection)) return "database";
  if (/^(imap|smtp):/i.test(connection)) return "mail";
  if (/^https:\/\/api\.telegram\.org$/i.test(connection)) return "telegram";
  if (/^https:\/\/[a-z0-9.-]*\.googleapis\.com$/i.test(connection)) return "google";
  return "api";
}

/** One of the user's Apps or pipelines that reaches it, by id, under its title now. */
export interface OutsideUserView {
  id: string;
  title: string;
}

/** What it was reached with, under its name now: a credential, an email account, a Google account. */
export interface OutsideUsingView {
  /** credential:<id>, email:<id>, google:<id>. */
  ref: string;
  /** Null: removed since. */
  name: string | null;
}

/**
 * M75-T4: one outside system Storm's steps reached (Settings → Outside systems), from the outside requests' log of the
 * last 30 days: who reaches it, with what, whether it works.
 */
export interface OutsideSystemView {
  connection: string;
  kind: OutsideSystemKind;
  /** Its requests in the log (the last 30 days). */
  requests: number;
  lastAt: string;
  lastWorkedAt: string | null;
  lastFailure: {
    at: string;
    kind: ReadFailureKind | null;
    status: number | null;
    runId: string | null;
    stepKey: string | null;
  } | null;
  /** Its failed requests in the last 7 days. */
  failures7d: number;
  apps: OutsideUserView[];
  pipelines: OutsideUserView[];
  using: OutsideUsingView[];
}

/** One request of the log, newest first on a system's page. */
export interface OutsideRequestView {
  requestId: string;
  at: string;
  method: string;
  path: string;
  status: number | null;
  failureKind: ReadFailureKind | null;
  durationMs: number;
  dryRun: boolean;
  runId: string | null;
  stepKey: string | null;
  stepType: string;
  /** Null: deleted since, or none. */
  pipeline: OutsideUserView | null;
}

export const OutsideRequestsQuerySchema = z.object({ connection: z.string().min(1).max(500) }).strict();
export type OutsideRequestsQuery = z.infer<typeof OutsideRequestsQuerySchema>;
