import { Prisma, type PrismaClient } from "./generated/prisma/client";
import { appTypes } from "./resources/app-types";
import { apps } from "./resources/apps";
import { dataItems } from "./resources/data-items";

/**
 * What a dry run of a pipeline started by an event can take as its event (the shaping is @realentity/storm-steps'
 * exampleTriggerData): the event its last real run got, a start flow.later scheduled for it, or an item of the type
 * its entity trigger watches, in its App.
 */
export interface RealEvent {
  /** {{trigger}} of its last run that wasn't a dry run and had one. */
  last: Record<string, unknown> | null;
  /** flow.later: a start scheduled for it, a pending one first. */
  scheduled: { data: Record<string, unknown>; key: string | null; fireAt: Date; scheduledByRunId: string | null } | null;
  /** entity.changed, entity.action: the newest item of the type in the pipeline's App, as it is kept. */
  entity: { appId: string; app: string; appSource: string | null; type: string; key: string; value: unknown; mine: unknown; stage: string | null } | null;
}

/** What its trigger watches: flow.later's starts, or an entity type of its App (by id, else by name). */
export interface RealEventWanted {
  later?: boolean;
  entityType?: string;
  appId?: string;
  app?: string;
}

export async function realEvent(client: PrismaClient, userId: string, pipelineId: string, want: RealEventWanted): Promise<RealEvent> {
  return {
    last: await lastEvent(client, userId, pipelineId),
    scheduled: want.later ? await scheduledStart(client, userId, pipelineId) : null,
    entity: want.entityType ? await newestEntity(client, userId, want) : null,
  };
}

async function lastEvent(client: PrismaClient, userId: string, pipelineId: string): Promise<Record<string, unknown> | null> {
  const run = await client.run.findFirst({
    where: { userId, dryRun: false, triggerData: { not: Prisma.DbNull }, pipelineVersion: { pipelineId } },
    orderBy: { startedAt: "desc" },
    select: { triggerData: true },
  });
  const data = run?.triggerData;
  return data && typeof data === "object" && !Array.isArray(data) ? data : null;
}

async function scheduledStart(client: PrismaClient, userId: string, pipelineId: string): Promise<RealEvent["scheduled"]> {
  // PENDING is the first of the statuses: the next start, else the latest one.
  const start = await client.scheduledStart.findFirst({ where: { userId, pipelineId }, orderBy: [{ status: "asc" }, { fireAt: "desc" }] });
  if (!start) return null;
  return { data: (start.data ?? {}) as Record<string, unknown>, key: start.key, fireAt: start.fireAt, scheduledByRunId: start.scheduledByRunId };
}

async function newestEntity(client: PrismaClient, userId: string, want: RealEventWanted): Promise<RealEvent["entity"]> {
  if (!want.appId && !want.app) return null;
  const owner = { userId };
  const app = await apps.tryGet(
    client,
    owner,
    want.appId ? { kind: "app", id: want.appId } : { kind: "app", acronym: want.app!, scope: owner },
  );
  if (!app) return null;
  const typeId = (await appTypes.ids(client, owner, { kind: "app", id: app.appId })).tryType(want.entityType!);
  if (typeId === null) return null;
  const row = await dataItems.latest(client, owner, { typeId });
  if (!row) return null;
  const version = app.currentVersionId
    ? await apps.versions.tryGet(client, owner, app.currentVersionId, { select: { source: true } })
    : null;
  return { appId: app.appId, app: app.name, appSource: version?.source ?? null, type: row.type, key: row.key, value: row.value, mine: row.mine, stage: row.stage };
}
