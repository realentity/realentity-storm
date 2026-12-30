import { PublicRunRequestSchema, type PublicRunRequest, type PublicRunView } from "@realentity/storm-shared";
import { Body, Controller, Get, HttpCode, Param, Post } from "@nestjs/common";
import { CurrentAccess, TokenRoute, type AuthenticatedAccess } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { PublicRunsService } from "./public-runs.service";

/** M81-T3: runs through the public API: a pipeline of an App the token may run, started as Run does; its runs read. */
@TokenRoute()
@Controller("v1")
export class V1RunsController {
  constructor(private readonly runs: PublicRunsService) {}

  /** Queues a run of the pipeline (by id or acronym in its App), as the Run button does: its gates still stop it. */
  @Post("apps/:app/pipelines/:pipeline/runs")
  @HttpCode(202)
  start(
    @CurrentAccess() access: AuthenticatedAccess,
    @Param("app") app: string,
    @Param("pipeline") pipeline: string,
    @Body(new ZodBodyPipe(PublicRunRequestSchema)) body: PublicRunRequest,
  ): Promise<PublicRunView> {
    return this.runs.start(access, app, pipeline, body.dryRun);
  }

  /** A run this token started: where it is, and its outputs once it is over. */
  @Get("runs/:runId")
  get(@CurrentAccess() access: AuthenticatedAccess, @Param("runId") runId: string): Promise<PublicRunView> {
    return this.runs.get(access, runId);
  }
}
