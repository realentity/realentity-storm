import { type ApprovedTarget } from "./generated/prisma/client";
import { type Db, ownerWhere, type UserOwner } from "./resources/resolver";

/** M59-T5: a target as an App keeps it: its kind (recipient, domain) and value (an address in lowercase, a host). */
export interface TargetKey {
  kind: string;
  value: string;
}

/**
 * M59-T5: the targets from an App's data that the user approved at a gate in Storm and that were sent to
 * (ApprovedTargets): known to the App's later gates. Written by the runner once a side effect is done, read by its
 * gates and the App's page, forgotten there. Kept per App, gone with it. Not a resource: only the user's own are read.
 */
export const approvedTargets = {
  /** The App's approvals of these targets, by `kind:value`. */
  async known(db: Db, owner: UserOwner, appId: string, targets: readonly TargetKey[]): Promise<Map<string, Date>> {
    if (targets.length === 0) return new Map();
    const rows = await db.approvedTarget.findMany({
      where: { ...ownerWhere(owner), appId, OR: targets.map((t) => ({ kind: t.kind, value: t.value })) },
      select: { kind: true, value: true, firstApprovedAt: true },
    });
    return new Map(rows.map((r) => [`${r.kind}:${r.value}`, r.firstApprovedAt]));
  },

  /** Keeps targets a done side effect was approved with: new ones first approved by `proposalId`, known ones again now. */
  async keep(db: Db, owner: UserOwner, appId: string, proposalId: string, targets: readonly TargetKey[]): Promise<void> {
    const now = new Date();
    for (const { kind, value } of targets) {
      await db.approvedTarget.upsert({
        where: { appId_kind_value: { appId, kind, value } },
        create: { userId: owner.userId, appId, kind, value, proposalId, firstApprovedAt: now, lastApprovedAt: now },
        update: { lastApprovedAt: now },
      });
    }
  },

  /** The App's approved targets, the latest first, with the run of the proposal that first approved each. */
  list(db: Db, owner: UserOwner, appId: string): Promise<(ApprovedTarget & { proposal: { runId: string } | null })[]> {
    return db.approvedTarget.findMany({
      where: { ...ownerWhere(owner), appId },
      orderBy: [{ lastApprovedAt: "desc" }, { value: "asc" }],
      include: { proposal: { select: { runId: true } } },
    });
  },

  /** Forgets one of the App's: new again at the next gate. False when the user's App has no such one. */
  async forget(db: Db, owner: UserOwner, appId: string, approvedTargetId: string): Promise<boolean> {
    const { count } = await db.approvedTarget.deleteMany({ where: { ...ownerWhere(owner), appId, approvedTargetId } });
    return count > 0;
  },
};
