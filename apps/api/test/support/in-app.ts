import { type PrismaClient } from "@realentity/storm-db";
import { parse } from "yaml";

/**
 * M77-T3c1: every pipeline is in an App. What a test sends to save or dry-run a pipeline: one whose text names no App
 * goes into a new App of its own (`newApp`), as the editor offers; one that names its App, or with one chosen
 * (`bindings.app`), as it is.
 */
export function inApp<T extends object>(source: string, rest?: T): { source: string; newApp?: true } & T {
  const named = (() => {
    try {
      const value = parse(source) as unknown;
      return typeof value === "object" && value !== null && "app" in value;
    } catch {
      return false;
    }
  })();
  const chosen = (rest as { bindings?: { app?: unknown } } | undefined)?.bindings?.app !== undefined;
  return { source, ...(rest ?? ({} as T)), ...(named || chosen ? {} : { newApp: true as const }) };
}

/**
 * M77-T3c1: what a test sends for a pipeline's next version: a text that names no App stays in the App the pipeline is
 * in (chosen by its id, as the editor's selector does); one that names its App, as it is.
 */
export function inItsApp<T extends object>(
  pipeline: { app: { appId: string } | null } | { appId: string | null },
  source: string,
  rest?: T,
): { source: string } & T {
  const body = inApp(source, rest);
  const appId = "app" in pipeline ? pipeline.app?.appId : pipeline.appId;
  if (!("newApp" in body) || !appId) return body;
  const { newApp: _newApp, ...kept } = body;
  const bindings = (rest as { bindings?: object } | undefined)?.bindings ?? {};
  return { ...kept, bindings: { ...bindings, app: appId } } as { source: string } & T;
}

/** M77-T3c2: the App a test's pipelines made in the database go into: one per user, keeping nothing (as a small App). */
export async function testsApp(prisma: PrismaClient, userId: string): Promise<{ appId: string; acronym: string }> {
  const found = await prisma.app.findFirst({ where: { userId, acronym: "tests" }, select: { appId: true, acronym: true } });
  if (found) return found;
  const app = await prisma.app.create({ data: { userId, name: "Tests", acronym: "tests" }, select: { appId: true, acronym: true } });
  const definition = { title: "Tests", acronym: "tests", icon: "list", pages: [], types: {} };
  const version = await prisma.appVersion.create({ data: { appId: app.appId, version: 1, definition, source: "title: Tests\nacronym: tests\n", refs: { pipelines: {} } } });
  await prisma.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
  return app;
}
