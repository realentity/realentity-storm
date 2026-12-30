import { apps as appResources, pipelines as pipelineResources } from "@realentity/storm-db";
import { ACRONYM, type PublicRunView, type RunDetailView } from "@realentity/storm-shared";
import { Injectable, NotFoundException } from "@nestjs/common";
import { type AuthenticatedAccess } from "../auth/public.decorator";
import { PrismaService } from "../database/prisma.service";
import { RunsService } from "../runs/runs.service";
import { AccessGrants } from "./access-grants";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINISHED = new Set(["DONE", "FAILED", "ABORTED"]);

/**
 * M81-T3 (notes: public API): runs started by an access token. A pipeline of an App the token may run is started as
 * the Run button starts it (RunsService.start), whatever its trigger, with no input: its gates still stop it for
 * approval in Storm, pausing, limits and budgets hold, and History names the token. A token reads only the runs it
 * started: anything else is a 404.
 */
@Injectable()
export class PublicRunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly grants: AccessGrants,
    private readonly runs: RunsService,
  ) {}

  async start(access: AuthenticatedAccess, appRef: string, pipelineRef: string, dryRun: boolean): Promise<PublicRunView> {
    const owner = { userId: access.userId };
    const appSignature = UUID.test(appRef) ? { kind: "app" as const, id: appRef } : ACRONYM.test(appRef) ? { kind: "app" as const, acronym: appRef, scope: owner } : null;
    const app = appSignature ? await appResources.tryGet(this.prisma.client, owner, appSignature, { select: { appId: true } }) : null;
    if (!app) throw new NotFoundException();
    this.grants.assert(access, app.appId, null, "run");
    const signature = UUID.test(pipelineRef)
      ? { kind: "pipeline" as const, id: pipelineRef }
      : ACRONYM.test(pipelineRef)
        ? { kind: "pipeline" as const, acronym: pipelineRef, scope: { appId: app.appId } }
        : null;
    const pipeline = signature ? await pipelineResources.tryGet(this.prisma.client, owner, signature, { select: { pipelineId: true, appId: true } }) : null;
    // A pipeline of another App, by its id, is as one that isn't there.
    if (!pipeline || pipeline.appId !== app.appId) throw new NotFoundException();
    const run = await this.runs.start(access.userId, pipeline.pipelineId, dryRun, "api", { accessTokenId: access.accessTokenId, name: access.name });
    return view(run);
  }

  async get(access: AuthenticatedAccess, runId: string): Promise<PublicRunView> {
    if (!UUID.test(runId)) throw new NotFoundException();
    const mine = await this.prisma.client.run.count({ where: { runId, userId: access.userId, accessTokenId: access.accessTokenId } });
    if (mine !== 1) throw new NotFoundException();
    return view(await this.runs.get(access.userId, runId));
  }
}

/** A run as the token reads it: where it is, what it waits for, and its steps' outputs once it is over. */
function view(run: RunDetailView): PublicRunView {
  const finished = FINISHED.has(run.status);
  const at = [...run.steps].reverse().find((step) => step.status !== "PENDING");
  const outputs: Record<string, unknown> = {};
  if (finished) {
    for (const step of run.steps) {
      if (step.itemIndex === null) outputs[step.stepKey] = step.output ?? null;
      else ((outputs[step.stepKey] ??= []) as unknown[])[step.itemIndex] = step.output ?? null;
    }
  }
  return {
    runId: run.runId,
    pipelineId: run.pipelineId,
    pipeline: run.pipelineName,
    status: run.status,
    dryRun: run.dryRun,
    step: at?.stepKey ?? null,
    waitingForApproval: run.proposals.some((proposal) => proposal.status === "PENDING_REVIEW"),
    summary: run.summary,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    outputs: finished ? outputs : null,
  };
}
