import { runs } from "@realentity/storm-db";
import { type LastRunView } from "@realentity/storm-shared";
import { type PrismaService } from "../database/prisma.service";

/** Each of the user's pipelines' latest real run (dry runs aside), by pipeline (M74-T9d: through `runs`). */
export async function lastRuns(prisma: PrismaService, userId: string): Promise<Map<string, LastRunView>> {
  const rows = await runs.latestPerPipeline(prisma.client, { userId });
  return new Map(
    rows.map((row) => [
      row.pipelineId,
      {
        runId: row.runId,
        status: row.status,
        failedItems: row.status === "DONE" ? row.failedSteps : 0,
        startedAt: row.startedAt.toISOString(),
      },
    ]),
  );
}
