import { payloadHash } from "@realentity/storm-crypto";
import { Prisma } from "@realentity/storm-db";
import { JobQueue } from "@realentity/storm-queue";
import {
  canonicalJson,
  unmaskEdit,
  type ApproveProposalRequest,
  type BatchDecisionView,
  type DecideBatchRequest,
  type CompiledDefinition,
  type ProposalStatusName,
  type ProposalView,
  type TargetView,
} from "@realentity/storm-shared";
import { StepCatalog } from "@realentity/storm-steps";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { ControlsService } from "../controls/controls.service";
import { PrismaService } from "../database/prisma.service";
import { EventsService } from "../events/events.service";
import { TelegramNotices } from "../telegram/telegram-notices";
import { proposalSenders, PROPOSAL_INCLUDE, proposalView, type ProposalWithContext } from "./proposal-view";

type Via = "the app" | "Telegram";

const ReviewSelectionSchema = z.object({ items: z.array(z.unknown()) }).strict();

/** What the worker writes on the steps a rejection skips (pipeline-runner). */
const REJECTED_AT_GATE = "Rejected at the gate";

/**
 * The user's decisions on proposals (docs/design.md §3). A decision records the exact payload and its hash, then queues
 * the run: the worker executes only that payload, and only if the hash still matches.
 */
@Injectable()
export class ProposalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: StepCatalog,
    private readonly controls: ControlsService,
    private readonly queue: JobQueue,
    private readonly events: EventsService,
    private readonly telegram: TelegramNotices,
  ) {}

  async list(userId: string, status: ProposalStatusName): Promise<ProposalView[]> {
    const proposals = await this.prisma.client.proposal.findMany({
      where: { userId, status },
      include: PROPOSAL_INCLUDE,
      orderBy: [{ dateCreated: "asc" }, { itemIndex: "asc" }],
    });
    const senders = await proposalSenders(this.prisma.client, userId, proposals);
    return proposals.map((p) => proposalView(p, senders.get(p.proposalId)));
  }

  async get(userId: string, proposalId: string): Promise<ProposalView> {
    const proposal = await this.find(userId, proposalId);
    const senders = await proposalSenders(this.prisma.client, userId, [proposal]);
    return proposalView(proposal, senders.get(proposalId));
  }

  /** `via`: where the user decided, for the Storm bot's message about it. */
  async approve(userId: string, proposalId: string, body: ApproveProposalRequest, via: Via = "the app"): Promise<ProposalView> {
    await this.controls.assertNotPaused(userId);
    const proposal = await this.find(userId, proposalId);
    assertPending(proposal);
    const original = proposal.originalPayload as Record<string, unknown>;
    const final = body.payload ? this.validEdit(proposal, body.payload) : original;
    assertTicked([{ targets: proposal.targets, payload: final }], body.approveNewTargets);
    const edited = canonicalJson(final) !== canonicalJson(original);

    await this.decide(proposal, {
      proposal: {
        status: "APPROVED",
        finalPayload: final as Prisma.InputJsonValue,
        payloadHash: payloadHash(final),
        approvedNewTargets: body.approveNewTargets,
      },
      decision: { kind: edited ? "EDITED" : "APPROVED", diff: edited ? { changed: changedFields(original, final) } : undefined },
    });
    await this.telegram.decided(proposalId, `✅ Approved${edited ? " with edits" : ""} in ${via}`);
    return this.get(userId, proposalId);
  }

  async reject(userId: string, proposalId: string, reason: string | undefined, via: Via = "the app"): Promise<ProposalView> {
    const proposal = await this.find(userId, proposalId);
    assertPending(proposal);
    await this.decide(proposal, { proposal: { status: "REJECTED" }, decision: { kind: "REJECTED", reason: reason ?? null } });
    await this.telegram.decided(proposalId, `✖ Rejected in ${via}`);
    return this.get(userId, proposalId);
  }

  /**
   * M53: a batch at once: proposals of one gate step of one run, each approved unedited (as approve() without an edit)
   * or rejected. All or none: one already decided, or of another run or step, refuses the whole batch. The run is queued
   * once.
   */
  async decideBatch(userId: string, body: DecideBatchRequest, via: Via = "the app"): Promise<BatchDecisionView> {
    if (body.approve.length > 0) await this.controls.assertNotPaused(userId);
    const ids = [...body.approve, ...body.reject];
    const proposals = await this.prisma.client.proposal.findMany({ where: { userId, proposalId: { in: ids } }, include: PROPOSAL_INCLUDE });
    if (proposals.length !== ids.length) throw new NotFoundException("Some of these proposals aren't there");
    const [first] = proposals;
    if (proposals.some((p) => p.runId !== first.runId || p.stepKey !== first.stepKey || p.step.type !== first.step.type)) {
      throw new BadRequestException("A batch is the proposals of one step of one run");
    }
    proposals.forEach(assertPending);
    const approving = new Set(body.approve);
    assertTicked(
      proposals.filter((p) => approving.has(p.proposalId)).map((p) => ({ targets: p.targets, payload: p.originalPayload as Record<string, unknown> })),
      body.approveNewTargets,
    );

    await this.prisma.client.$transaction(async (tx) => {
      for (const proposal of proposals) {
        const original = proposal.originalPayload as Record<string, unknown>;
        const approve = approving.has(proposal.proposalId);
        const updated = await tx.proposal.updateMany({
          where: { proposalId: proposal.proposalId, status: "PENDING_REVIEW" },
          data: approve
            ? {
                status: "APPROVED",
                finalPayload: original as Prisma.InputJsonValue,
                payloadHash: payloadHash(original),
                approvedNewTargets: body.approveNewTargets,
              }
            : { status: "REJECTED" },
        });
        if (updated.count === 0) throw new ConflictException("One of these proposals was already decided: nothing was decided");
        await tx.decision.create({
          data: {
            proposalId: proposal.proposalId,
            kind: approve ? "APPROVED" : "REJECTED",
            reason: approve ? null : (body.reason ?? null),
          },
        });
      }
    });
    for (const proposal of proposals) {
      const approved = approving.has(proposal.proposalId);
      await this.events.publish(userId, {
        type: "proposal",
        proposalId: proposal.proposalId,
        runId: proposal.runId,
        status: approved ? "APPROVED" : "REJECTED",
      });
      if (approved && proposal.step.type === "gate.act") await this.queue.enqueueLearning(proposal.proposalId);
    }
    await this.telegram.decidedBatch(ids, approving, via);
    // M53-T4: the run goes on once, with every item decided.
    await this.queue.enqueueRun({ runId: first.runId, headed: first.run.headed });
    return { approved: body.approve.length, rejected: body.reject.length };
  }

  /**
   * A rejection by mistake: the proposal waits for a decision again. Only while its run waits for the user and nothing went
   * on since the rejection but other items of the same list; the rejection's skips are undone, and its decision goes,
   * so reflection never learns from it.
   */
  async undoReject(userId: string, proposalId: string): Promise<ProposalView> {
    const proposal = await this.find(userId, proposalId);
    if (proposal.status !== "REJECTED" || !proposal.decision) {
      throw new ConflictException(`This proposal is ${proposal.status}, not rejected`);
    }
    const decidedAt = proposal.decision.decidedAt;
    const steps = (proposal.run.pipelineVersion.definition as unknown as CompiledDefinition).steps;
    const forEachOf = (stepKey: string) => steps.find((s) => s.id === stepKey)?.forEach;

    await this.prisma.client.$transaction(async (tx) => {
      // Holds the run's row, so the worker can't claim the run until this is saved.
      const held = await tx.run.updateMany({ where: { runId: proposal.runId, status: "WAITING_FOR_USER" }, data: { status: "WAITING_FOR_USER" } });
      if (held.count === 0) throw new ConflictException("The run no longer waits for you, so the rejection can't be undone");

      const rows = await tx.step.findMany({ where: { runId: proposal.runId } });
      const gate = rows.find((s) => s.stepId === proposal.stepId);
      const list = gate ? forEachOf(gate.stepKey) : undefined;
      const skippedByIt = rows.filter((s) => s.status === "SKIPPED" && s.error === REJECTED_AT_GATE && s.itemIndex === proposal.itemIndex);
      const otherItem = (s: (typeof rows)[number]) => list !== undefined && s.itemIndex !== proposal.itemIndex && forEachOf(s.stepKey) === list;
      const since = (date: Date | null) => date !== null && date >= decidedAt;
      const moved = rows.find(
        (s) => s !== gate && !skippedByIt.includes(s) && !otherItem(s) && (since(s.startedAt) || since(s.finishedAt)),
      );
      if (moved) throw new ConflictException(`The run went on after the rejection (${moved.stepKey}), so it can't be undone`);

      await tx.step.deleteMany({ where: { stepId: { in: skippedByIt.map((s) => s.stepId) } } });
      await tx.step.update({ where: { stepId: proposal.stepId }, data: { status: "WAITING", output: Prisma.DbNull, finishedAt: null } });
      await tx.decision.delete({ where: { proposalId } });
      await tx.proposal.update({
        where: { proposalId },
        data: { status: "PENDING_REVIEW", finalPayload: Prisma.DbNull, payloadHash: null, approvedNewTargets: [] },
      });
    });
    await this.events.publish(userId, { type: "proposal", proposalId, runId: proposal.runId, status: "PENDING_REVIEW" });
    await this.telegram.decided(proposalId, "↩ Rejection undone in the app: decide there");
    return this.get(userId, proposalId);
  }

  /** Saves the decision unless another one got there first, then queues the run to continue. */
  private async decide(
    proposal: ProposalWithContext,
    change: {
      proposal: Prisma.ProposalUpdateManyMutationInput & { status: "APPROVED" | "REJECTED" };
      decision: Omit<Prisma.DecisionCreateManyInput, "proposalId">;
    },
  ): Promise<void> {
    await this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.proposal.updateMany({
        where: { proposalId: proposal.proposalId, status: "PENDING_REVIEW" },
        data: change.proposal,
      });
      if (updated.count === 0) throw new ConflictException("This proposal was already decided");
      await tx.decision.create({ data: { ...change.decision, proposalId: proposal.proposalId } });
    });
    await this.events.publish(proposal.userId, {
      type: "proposal",
      proposalId: proposal.proposalId,
      runId: proposal.runId,
      status: change.proposal.status,
    });
    await this.queue.enqueueRun({ runId: proposal.runId, headed: proposal.run.headed });
    // What the user approves to be sent becomes a few-shot example of the step that wrote it (docs/design.md §8).
    if (change.proposal.status === "APPROVED" && proposal.step.type === "gate.act") {
      await this.queue.enqueueLearning(proposal.proposalId);
    }
  }

  /** An edited payload must still be valid input of the step it approves (gate.act) or a selection (gate.review). */
  private validEdit(proposal: ProposalWithContext, payload: Record<string, unknown>): Record<string, unknown> {
    let schema: z.ZodType<Record<string, unknown>> = ReviewSelectionSchema;
    if (proposal.step.type === "gate.act") {
      const definition = proposal.run.pipelineVersion.definition as unknown as CompiledDefinition;
      const type = definition.steps.find((s) => s.id === proposal.stepKey)?.type;
      const step = type ? this.catalog.get(type) : undefined;
      if (!step) throw new ConflictException(`Step "${proposal.stepKey}" is no longer in the catalog`);
      schema = step.input;
    }
    // M52: the user saw an encrypted field's value as ***: where the edit still shows it, its handle goes on.
    const result = schema.safeParse(unmaskEdit(proposal.originalPayload, payload));
    if (result.success) return result.data;
    throw new BadRequestException({
      message: "The edited payload is not valid",
      errors: result.error.issues.map((issue) => ({ path: ["payload", ...issue.path].join("."), message: issue.message })),
    });
  }

  private async find(userId: string, proposalId: string): Promise<ProposalWithContext> {
    const proposal = await this.prisma.client.proposal.findFirst({ where: { proposalId, userId }, include: PROPOSAL_INCLUDE });
    if (!proposal) throw new NotFoundException();
    return proposal;
  }
}

function assertPending(proposal: ProposalWithContext): void {
  if (proposal.status !== "PENDING_REVIEW") throw new ConflictException(`This proposal is ${proposal.status}, not waiting for a decision`);
}

/** Top-level fields whose value differs: enough for the inbox and for learning from edits (M6). */
function changedFields(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return keys.filter((key) => canonicalJson(before[key] ?? null) !== canonicalJson(after[key] ?? null));
}

/**
 * M59-T5: a target from an App's data the App hasn't approved before (a Candidate's email) is approved only ticked, in
 * Storm: one left unticked refuses the approval, saying where it comes from, before anything acts.
 */
function assertTicked(proposals: readonly { targets: unknown; payload: Record<string, unknown> }[], ticked: readonly string[]): void {
  // Only what the approved payload still sends to: an edit may have taken one out (what it puts in is validEdit's).
  const sends = (p: { payload: Record<string, unknown> }, t: TargetView) => JSON.stringify(p.payload[t.field] ?? null).toLowerCase().includes(t.value);
  const unticked = proposals.flatMap((p) =>
    ((p.targets as TargetView[] | null) ?? []).filter((t) => t.from && t.isNew && !ticked.includes(t.value) && sends(p, t)),
  );
  if (unticked.length === 0) return;
  const said = [...new Set(unticked.map((t) => `${t.value} (from a ${t.from}, written by a pipeline)`))].join(", ");
  throw new BadRequestException(`Not approved before: ${said}. Tick it to approve it`);
}
