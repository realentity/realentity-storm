import { type Prisma } from "@realentity/storm-db";
import { type CompiledDefinition } from "@realentity/storm-shared";
import { type PrismaService } from "../database/prisma.service";
import { appOf } from "./app-pipelines";

/** A pipeline's version in a save point. Its name then: one deleted since is still named. */
export interface SavePointPipeline {
  pipelineId: string;
  pipelineVersionId: string;
  name: string;
}

/**
 * M72-T7: before a save of the App or of one of its pipelines writes anything, with the App to itself: the versions
 * that belong together once the whole transaction is done (one save point, however many it saves), what Restore goes
 * back to. An App with none yet (saved before there were any) first gets one of its versions as they are now, so that
 * save can be gone back on too; a new App (`isNew`) has nothing before it.
 */
export async function keepSavePoint(prisma: PrismaService, appId: string, isNew = false): Promise<void> {
  if (!prisma.beforeCommit(`save-point:${appId}`, () => record(prisma, appId)) || isNew) return;
  if (!(await prisma.client.appSavePoint.findFirst({ where: { appId }, select: { appSavePointId: true } }))) await record(prisma, appId);
}

async function record(prisma: PrismaService, appId: string): Promise<void> {
  const { userId, currentVersionId } = await prisma.client.app.findUniqueOrThrow({ where: { appId } });
  if (!currentVersionId) return;
  const apps = await prisma.client.app.findMany({ where: { userId }, select: { appId: true, name: true } });
  const saved = await prisma.client.pipeline.findMany({ where: { userId, currentVersionId: { not: null } }, orderBy: { name: "asc" } });
  const versions = await prisma.client.pipelineVersion.findMany({
    where: { pipelineVersionId: { in: saved.map((p) => p.currentVersionId!) } },
    select: { pipelineVersionId: true, definition: true },
  });
  const pipelines = saved.flatMap(({ pipelineId, currentVersionId: pipelineVersionId, name }): SavePointPipeline[] => {
    const version = versions.find((v) => v.pipelineVersionId === pipelineVersionId);
    const app = appOf(version?.definition as unknown as CompiledDefinition | undefined, apps);
    return version && app?.appId === appId ? [{ pipelineId, pipelineVersionId: version.pipelineVersionId, name }] : [];
  });
  const last = await prisma.client.appSavePoint.findFirst({ where: { appId }, orderBy: { number: "desc" }, select: { number: true } });
  await prisma.client.appSavePoint.create({
    data: { appId, number: (last?.number ?? 0) + 1, appVersionId: currentVersionId, pipelines: pipelines as unknown as Prisma.InputJsonValue },
  });
}
