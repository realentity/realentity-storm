import { AppBusyError, AppPausedError, apps, lockAppAlone, lockAppShared, lockItems, lockPipeline } from "@realentity/storm-db";
import { ConflictException, NotFoundException } from "@nestjs/common";
import { type PrismaService } from "../database/prisma.service";

/** How long the api waits for a lock: well within a transaction's 60 seconds (PrismaService.transaction). */
const WAIT_MS = 20_000;

/**
 * How long a save of an App, or its deletion, may take in all: its data, or its pipelines' runs, may be many. What
 * saves an App in a transaction of its own (a draft, a proposal, an import) has to give it this, as the first one
 * counts. A pipeline waits longer than it (the worker's changingData).
 */
export const SAVE_MS = 600_000;

/** M72-T7: a save of the App, or its deletion: `work` in one transaction, with the App to itself. It reads the App again in it. */
export function savingApp<T>(prisma: PrismaService, userId: string, appId: string, work: () => Promise<T>): Promise<T> {
  return savingApps(prisma, userId, [appId], work);
}

/**
 * The same for what saves in several Apps (a pipeline that moves from one to another), or in none. Always in one
 * order, so two of them never each have the App the other waits for.
 */
export function savingApps<T>(prisma: PrismaService, userId: string, appIds: readonly string[], work: () => Promise<T>): Promise<T> {
  return locked(prisma, userId, [...new Set(appIds)].sort(), (appId) => lockAppAlone(prisma.client, appId, WAIT_MS), work, SAVE_MS);
}

/**
 * M72-T7: a change of the App's data: `work` in one transaction, never during a save of the App. It reads the App in it.
 * Not while it is paused (M72-T7e): a change of yours waits until it is resumed.
 */
export function changingData<T>(prisma: PrismaService, userId: string, appId: string, work: () => Promise<T>): Promise<T> {
  return holdingApp(prisma, userId, appId, async () => {
    const app = await apps.get(prisma.client, { userId }, { kind: "app", id: appId }, { select: { name: true, pausedAt: true } });
    if (app.pausedAt) throw new ConflictException(new AppPausedError(app.name, "its data can't be changed").message);
    return work();
  });
}

/** What only has to wait for a save of the App (a draft opened from an earlier save): as changingData, paused or not. */
export function holdingApp<T>(prisma: PrismaService, userId: string, appId: string, work: () => Promise<T>): Promise<T> {
  return locked(prisma, userId, [appId], () => lockAppShared(prisma.client, appId, WAIT_MS), work);
}

/** In either, before they are read: the items of these types (only these keys, when given). */
export function holdItems(prisma: PrismaService, userId: string, appId: string, types: readonly string[], keys?: readonly string[]): Promise<void> {
  return refusingBusy(() => lockItems(prisma.client, { userId }, appId, types, keys));
}

/** In a transaction, before its versions are read: the pipeline, for a save, a new draft or a discarded one. */
export function holdPipeline(prisma: PrismaService, userId: string, pipelineId: string): Promise<void> {
  return refusingBusy(() => lockPipeline(prisma.client, userId, pipelineId, WAIT_MS));
}

function locked<T>(
  prisma: PrismaService,
  userId: string,
  appIds: readonly string[],
  lock: (appId: string) => Promise<void>,
  work: () => Promise<T>,
  limitMs?: number,
): Promise<T> {
  return prisma.transaction(async () => {
    for (const appId of appIds) {
      // Only the user's own App is ever locked.
      if (!(await apps.tryGet(prisma.client, { userId }, { kind: "app", id: appId }, { select: { appId: true } })))
        throw new NotFoundException();
      await refusingBusy(() => lock(appId));
    }
    return work();
  }, limitMs);
}

async function refusingBusy(lock: () => Promise<void>): Promise<void> {
  try {
    await lock();
  } catch (error) {
    throw error instanceof AppBusyError ? new ConflictException(error.message) : error;
  }
}
