import { type PrismaClient } from "./generated/prisma/client";

/**
 * A topic's upkeep cost (M44-T5): what the topic steps spent, shared out among the topics they were for, by day. Only
 * where the money went: the budget counts the steps themselves (runs.spentSince); what it adds up to, runs.topicCostsSince.
 */
export async function addTopicCosts(
  prisma: PrismaClient,
  userId: string,
  source: string,
  shares: Map<string, number>,
  at = new Date(),
): Promise<void> {
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  for (const [topicId, costUsd] of shares) {
    if (!(costUsd > 0)) continue;
    await prisma.topicCost.upsert({
      where: { topicId_day_source: { topicId, day, source } },
      create: { userId, topicId, day, source, costUsd },
      update: { costUsd: { increment: costUsd } },
    });
  }
}

/** Shares a cost evenly among topics (a call about two topics: half each). */
export function share(into: Map<string, number>, topicIds: string[], costUsd: number): void {
  const ids = [...new Set(topicIds)];
  if (!ids.length || !(costUsd > 0)) return;
  for (const id of ids) into.set(id, (into.get(id) ?? 0) + costUsd / ids.length);
}
