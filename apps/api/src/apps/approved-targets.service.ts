import { approvedTargets, apps as appResources } from "@realentity/storm-db";
import { type ApprovedTargetView, type TargetKind } from "@realentity/storm-shared";
import { Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";

/**
 * M59-T5: an App's approved targets (an address or a host from its data, approved at a gate in Storm and sent to),
 * listed on its page, each to forget: new again at the next gate.
 */
@Injectable()
export class ApprovedTargetsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string, appId: string): Promise<ApprovedTargetView[]> {
    await this.appOf(userId, appId);
    const rows = await approvedTargets.list(this.prisma.client, { userId }, appId);
    return rows.map((r) => ({
      approvedTargetId: r.approvedTargetId,
      kind: r.kind as TargetKind,
      value: r.value,
      firstApprovedAt: r.firstApprovedAt.toISOString(),
      lastApprovedAt: r.lastApprovedAt.toISOString(),
      runId: r.proposal?.runId ?? null,
    }));
  }

  async forget(userId: string, appId: string, approvedTargetId: string): Promise<void> {
    await this.appOf(userId, appId);
    if (!(await approvedTargets.forget(this.prisma.client, { userId }, appId, approvedTargetId))) throw new NotFoundException();
  }

  /** The user's App, or 404. */
  private async appOf(userId: string, appId: string): Promise<void> {
    if (!(await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId }))) throw new NotFoundException();
  }
}
