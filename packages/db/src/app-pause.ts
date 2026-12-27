import { type Prisma, type PrismaClient } from "./generated/prisma/client";
import { apps } from "./resources/apps";

type Db = PrismaClient | Prisma.TransactionClient;

/** What a pipeline's version says of its App: its id since M39; its acronym (M74-T2c1) as its text names it. */
export interface RunsIn {
  appId?: string | null;
  app?: string | null;
}

/** The App a version's definition names: `refs.appId`, else `app`. */
export function runsIn(definition: unknown): RunsIn {
  const { app, refs } = (definition ?? {}) as { app?: unknown; refs?: { appId?: unknown } };
  return {
    ...(typeof refs?.appId === "string" ? { appId: refs.appId } : {}),
    ...(typeof app === "string" ? { app } : {}),
  };
}

/** M72-T7e: an App the user paused. No new run of it starts; its data changes only by runs that started before it. */
export class AppPausedError extends Error {
  constructor(
    readonly app: string,
    what = "no new run of its pipelines starts",
  ) {
    super(`"${app}" is paused: ${what} until it is resumed`);
  }
}

/** The App a run of this version belongs to, when it is paused: by the id its version names, else by its acronym. */
export async function pausedApp(prisma: Db, userId: string, names: RunsIn): Promise<{ appId: string; name: string; pausedAt: Date } | null> {
  const owner = { userId };
  if (!names.appId && !names.app) return null;
  const signature = names.appId ? { kind: "app" as const, id: names.appId } : { kind: "app" as const, acronym: names.app!, scope: owner };
  const app = await apps.tryGet(prisma, owner, signature, { select: { appId: true, name: true, pausedAt: true } });
  return app?.pausedAt ? { appId: app.appId, name: app.name, pausedAt: app.pausedAt } : null;
}

/** Throws AppPausedError when the App a version belongs to is paused: a new run of it doesn't start (a dry run does). */
export async function assertRuns(prisma: Db, userId: string, definition: unknown): Promise<void> {
  const paused = await pausedApp(prisma, userId, runsIn(definition));
  if (paused) throw new AppPausedError(paused.name);
}

/** Runs that aren't over: queued, running, or waiting for the user; dry runs too. */
export const UNFINISHED = ["QUEUED", "RUNNING", "WAITING_FOR_USER"] as const;

/** M72-T7e: an App's runs that aren't over, as each run's own version names its App, newest first. */
export async function unfinishedRuns(prisma: Db, userId: string, app: { appId: string; acronym?: string }) {
  const runs = await prisma.run.findMany({
    where: {
      userId,
      status: { in: [...UNFINISHED] },
      pipelineVersion: {
        OR: [
          { definition: { path: ["refs", "appId"], equals: app.appId } },
          ...(app.acronym ? [{ definition: { path: ["app"], equals: app.acronym } }] : []),
        ],
      },
    },
    include: { pipelineVersion: { select: { definition: true, pipeline: { select: { pipelineId: true, name: true } } } } },
    orderBy: { startedAt: "desc" },
  });
  return runs.filter((run) => {
    const names = runsIn(run.pipelineVersion.definition);
    return names.appId ? names.appId === app.appId : app.acronym !== undefined && names.app === app.acronym;
  });
}
