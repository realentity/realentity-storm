import { type OutsideRequest } from "./generated/prisma/client";
import { type Db, ownerWhere, type Owner, type UserOwner } from "./resources/resolver";

/** M75-T4: one outside request a step made, as the runner records it. */
export interface NewOutsideRequest {
  appId?: string | null;
  pipelineId?: string | null;
  runId?: string | null;
  stepKey?: string | null;
  stepType: string;
  dryRun: boolean;
  connection: string;
  method: string;
  path: string;
  status?: number | null;
  failureKind?: string | null;
  durationMs: number;
  using: readonly string[];
}

/** What the log says of one connection: who reaches it, with what, when it last worked or failed. */
export interface ConnectionSummary {
  connection: string;
  requests: number;
  lastAt: Date;
  lastWorkedAt: Date | null;
  lastFailure: Pick<OutsideRequest, "at" | "failureKind" | "runId" | "stepKey" | "status"> | null;
  /** Its failed requests since `since`. */
  failuresSince: number;
  appIds: string[];
  pipelineIds: string[];
  using: string[];
}

/**
 * M75-T4: the log of outside requests (OutsideRequests): every request a step made to an API, a database, a mail
 * server, Google or Telegram, one row each, never a secret. Written by the runner as its steps report them, read by
 * Settings → Outside systems, pruned after 30 days by the worker's nightly maintenance. A log, not a resource: no
 * signature reaches a row, only the user's own are read.
 */
export const outsideRequests = {
  /** Records one of the user's requests. */
  async add(db: Db, owner: UserOwner, entry: NewOutsideRequest): Promise<void> {
    await db.outsideRequest.create({
      data: {
        userId: owner.userId,
        appId: entry.appId ?? null,
        pipelineId: entry.pipelineId ?? null,
        runId: entry.runId ?? null,
        stepKey: entry.stepKey ?? null,
        stepType: entry.stepType,
        dryRun: entry.dryRun,
        connection: entry.connection,
        method: entry.method,
        path: entry.path,
        status: entry.status ?? null,
        failureKind: entry.failureKind ?? null,
        durationMs: Math.max(0, Math.round(entry.durationMs)),
        using: [...entry.using],
      },
    });
  },

  /** Everyone's requests from before `before` go (the worker, nightly). How many went. */
  async prune(db: Db, before: Date): Promise<number> {
    return (await db.outsideRequest.deleteMany({ where: { at: { lt: before } } })).count;
  },

  /** Each connection the owner's steps reached, newest first: what the log says of it; failures counted since `since`. */
  async connections(db: Db, owner: Owner, since: Date): Promise<ConnectionSummary[]> {
    const mine = ownerWhere(owner);
    const [all, worked, failed, lastFailures, users] = await Promise.all([
      db.outsideRequest.groupBy({ by: ["connection"], where: mine, _count: { _all: true }, _max: { at: true } }),
      db.outsideRequest.groupBy({ by: ["connection"], where: { ...mine, failureKind: null }, _max: { at: true } }),
      db.outsideRequest.groupBy({ by: ["connection"], where: { ...mine, failureKind: { not: null }, at: { gte: since } }, _count: { _all: true } }),
      db.outsideRequest.findMany({
        where: { ...mine, failureKind: { not: null } },
        orderBy: { at: "desc" },
        distinct: ["connection"],
        select: { connection: true, at: true, failureKind: true, runId: true, stepKey: true, status: true },
      }),
      db.outsideRequest.findMany({
        where: mine,
        distinct: ["connection", "appId", "pipelineId", "using"],
        select: { connection: true, appId: true, pipelineId: true, using: true },
      }),
    ]);
    const lastWorked = new Map(worked.map((w) => [w.connection, w._max.at]));
    const failures = new Map(failed.map((f) => [f.connection, f._count._all]));
    const lastFailure = new Map(lastFailures.map(({ connection, ...rest }) => [connection, rest]));
    const of = (connection: string, pick: (row: (typeof users)[number]) => readonly (string | null)[]) => [
      ...new Set(users.filter((u) => u.connection === connection).flatMap((u) => pick(u).filter((v): v is string => v !== null))),
    ];
    return all
      .map((row) => ({
        connection: row.connection,
        requests: row._count._all,
        lastAt: row._max.at!,
        lastWorkedAt: lastWorked.get(row.connection) ?? null,
        lastFailure: lastFailure.get(row.connection) ?? null,
        failuresSince: failures.get(row.connection) ?? 0,
        appIds: of(row.connection, (u) => [u.appId]),
        pipelineIds: of(row.connection, (u) => [u.pipelineId]),
        using: of(row.connection, (u) => u.using),
      }))
      .sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime());
  },

  /** The owner's latest requests to a connection, newest first. */
  recent: (db: Db, owner: Owner, connection: string, take: number): Promise<OutsideRequest[]> =>
    db.outsideRequest.findMany({ where: { ...ownerWhere(owner), connection }, orderBy: { at: "desc" }, take }),
};
