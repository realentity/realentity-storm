import { AppBusyError, lockAppAlone, lockAppShared, lockItems } from "@realentity/storm-db";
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
  return locked(prisma, userId, appId, () => lockAppAlone(prisma.client, appId, WAIT_MS), work, SAVE_MS);
}

/** M72-T7: a change of the App's data: `work` in one transaction, never during a save of the App. It reads the App in it. */
export function changingData<T>(prisma: PrismaService, userId: string, appId: string, work: () => Promise<T>): Promise<T> {
  return locked(prisma, userId, appId, () => lockAppShared(prisma.client, appId, WAIT_MS), work);
}

/** In either, before they are read: the items of these types (only these keys, when given). */
export function holdItems(prisma: PrismaService, appId: string, types: readonly string[], keys?: readonly string[]): Promise<void> {
  return refusingBusy(() => lockItems(prisma.client, appId, types, keys));
}

function locked<T>(prisma: PrismaService, userId: string, appId: string, lock: () => Promise<void>, work: () => Promise<T>, limitMs?: number): Promise<T> {
  return prisma.transaction(async () => {
    // Only the user's own App is ever locked.
    if (!(await prisma.client.app.findFirst({ where: { appId, userId }, select: { appId: true } }))) throw new NotFoundException();
    await refusingBusy(lock);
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
