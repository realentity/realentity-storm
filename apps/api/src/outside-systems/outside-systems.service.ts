import {
  apps,
  credentials,
  emailAccounts,
  googleAccounts,
  outsideRequests,
  pipelines,
  type OutsideRequest,
} from "@realentity/storm-db";
import {
  isReadFailureKind,
  outsideSystemKind,
  type OutsideRequestView,
  type OutsideSystemView,
  type OutsideUserView,
} from "@realentity/storm-shared";
import { Injectable } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A system's page: its latest requests. */
const RECENT = 100;

/**
 * M75-T4: Settings → Outside systems, read only: each outside system the user's steps reached, from the outside
 * requests' log, with the Apps, pipelines and credentials under their names now (by id: a rename shows, a removal says so).
 */
@Injectable()
export class OutsideSystemsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string, now = new Date()): Promise<OutsideSystemView[]> {
    const owner = { userId };
    const rows = await outsideRequests.connections(this.prisma.client, owner, new Date(now.getTime() - 7 * DAY_MS));
    const names = await this.names(
      userId,
      rows.flatMap((r) => r.appIds),
      rows.flatMap((r) => r.pipelineIds),
      rows.flatMap((r) => r.using),
    );
    return rows.map((row) => ({
      connection: row.connection,
      kind: outsideSystemKind(row.connection),
      requests: row.requests,
      lastAt: row.lastAt.toISOString(),
      lastWorkedAt: row.lastWorkedAt?.toISOString() ?? null,
      lastFailure: row.lastFailure && {
        at: row.lastFailure.at.toISOString(),
        kind: isReadFailureKind(row.lastFailure.failureKind) ? row.lastFailure.failureKind : null,
        status: row.lastFailure.status,
        runId: row.lastFailure.runId,
        stepKey: row.lastFailure.stepKey,
      },
      failures7d: row.failuresSince,
      apps: row.appIds.flatMap((id) => (names.apps.has(id) ? [{ id, title: names.apps.get(id)! }] : [])),
      pipelines: row.pipelineIds.flatMap((id) => (names.pipelines.has(id) ? [{ id, title: names.pipelines.get(id)! }] : [])),
      using: row.using.map((ref) => ({ ref, name: names.using.get(ref) ?? null })),
    }));
  }

  async requests(userId: string, connection: string): Promise<OutsideRequestView[]> {
    const rows = await outsideRequests.recent(this.prisma.client, { userId }, connection, RECENT);
    const names = await this.names(userId, [], rows.flatMap((r) => (r.pipelineId ? [r.pipelineId] : [])), []);
    return rows.map((row) => requestView(row, row.pipelineId && names.pipelines.has(row.pipelineId) ? { id: row.pipelineId, title: names.pipelines.get(row.pipelineId)! } : null));
  }

  /** The titles and names now of what the log holds by id; one removed since isn't in them. */
  private async names(
    userId: string,
    appIds: string[],
    pipelineIds: string[],
    using: string[],
  ): Promise<{ apps: Map<string, string>; pipelines: Map<string, string>; using: Map<string, string> }> {
    const db = this.prisma.client;
    const owner = { userId };
    const ids = (prefix: string) => [...new Set(using.filter((u) => u.startsWith(prefix)).map((u) => u.slice(prefix.length)))];
    const [appRows, pipelineRows, credentialRows, emailRows, googleRows] = await Promise.all([
      // A pipeline or an App not saved yet (a new one's dry run) is named too.
      appIds.length ? apps.list(db, owner, { where: { appId: { in: [...new Set(appIds)] } } }) : [],
      pipelineIds.length ? pipelines.list(db, owner, { where: { pipelineId: { in: [...new Set(pipelineIds)] } } }) : [],
      credentials.list(db, owner, { where: { credentialId: { in: ids("credential:") } }, select: { credentialId: true, name: true } }),
      emailAccounts.list(db, owner, { where: { emailAccountId: { in: ids("email:") } }, select: { emailAccountId: true, address: true } }),
      googleAccounts.list(db, owner, { where: { googleAccountId: { in: ids("google:") } }, select: { googleAccountId: true, email: true } }),
    ]);
    return {
      apps: new Map(appRows.map((app) => [app.id, app.title])),
      pipelines: new Map(pipelineRows.map((pipeline) => [pipeline.id, pipeline.title])),
      using: new Map<string, string>([
        ...credentialRows.map((c): [string, string] => [`credential:${c.credentialId}`, c.name]),
        ...emailRows.map((e): [string, string] => [`email:${e.emailAccountId}`, e.address]),
        ...googleRows.map((g): [string, string] => [`google:${g.googleAccountId}`, g.email]),
      ]),
    };
  }
}

function requestView(row: OutsideRequest, pipeline: OutsideUserView | null): OutsideRequestView {
  return {
    requestId: row.requestId,
    at: row.at.toISOString(),
    method: row.method,
    path: row.path,
    status: row.status,
    failureKind: isReadFailureKind(row.failureKind) ? row.failureKind : null,
    durationMs: row.durationMs,
    dryRun: row.dryRun,
    runId: row.runId,
    stepKey: row.stepKey,
    stepType: row.stepType,
    pipeline,
  };
}

