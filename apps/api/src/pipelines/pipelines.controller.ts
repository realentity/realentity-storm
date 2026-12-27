import {
  CompilePipelineSchema,
  DryRunPipelineSchema,
  CreatePipelineSchema,
  PipelineSourceSchema,
  UpdatePipelineSchema,
  type CompilePipelineRequest,
  type CompilePipelineResponse,
  type DryRunPipelineRequest,
  type DryRunPipelineResponse,
  type PipelineDetailView,
  type CreatePipelineRequest,
  type PipelineSourceRequest,
  type PipelineSummaryView,
  type PipelineVersionView,
  type UpdatePipelineRequest,
} from "@realentity/storm-shared";
import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { PipelinesService } from "./pipelines.service";

@Controller("pipelines")
export class PipelinesController {
  constructor(private readonly pipelines: PipelinesService) {}

  /** Compile only (review screen): errors, or the compiled plan + policy, and the diff when pipelineId is given. */
  @Post("compile")
  @HttpCode(200)
  compile(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(CompilePipelineSchema)) body: CompilePipelineRequest,
  ): Promise<CompilePipelineResponse> {
    return this.pipelines.compile(user.userId, body.source, body.pipelineId, body.bindings);
  }

  /** Dry run before saving: the source becomes the draft (of a new pipeline without pipelineId) and a dry run starts. */
  @Post("dry-run")
  @HttpCode(202)
  dryRun(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(DryRunPipelineSchema)) body: DryRunPipelineRequest,
  ): Promise<DryRunPipelineResponse> {
    // M77-T3a: a new pipeline's first dry run, in a new App of its own.
    if (body.newApp && !body.pipelineId) return this.pipelines.dryRunInNewApp(user.userId, body.source, body.stopAfter, body.bindings);
    return this.pipelines.dryRun(user.userId, body.source, body.pipelineId, body.stopAfter, body.bindings);
  }

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<PipelineSummaryView[]> {
    return this.pipelines.list(user.userId);
  }

  @Post()
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(CreatePipelineSchema)) body: CreatePipelineRequest,
  ): Promise<PipelineDetailView> {
    if (body.newApp) return this.pipelines.createInNewApp(user.userId, body.source, { ...body.bindings });
    return this.pipelines.create(user.userId, body.source, { ...body.bindings });
  }

  @Get(":pipelineId")
  get(@CurrentUser() user: AuthenticatedUser, @Param("pipelineId", ParseUUIDPipe) pipelineId: string): Promise<PipelineDetailView> {
    return this.pipelines.get(user.userId, pipelineId);
  }

  @Patch(":pipelineId")
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param("pipelineId", ParseUUIDPipe) pipelineId: string,
    @Body(new ZodBodyPipe(UpdatePipelineSchema)) body: UpdatePipelineRequest,
  ): Promise<PipelineDetailView> {
    return this.pipelines.update(user.userId, pipelineId, body);
  }

  /** Deletes the pipeline with its versions and runs; 409 while a run of it is going or something starts it. */
  @Delete(":pipelineId")
  @HttpCode(204)
  remove(@CurrentUser() user: AuthenticatedUser, @Param("pipelineId", ParseUUIDPipe) pipelineId: string): Promise<void> {
    return this.pipelines.remove(user.userId, pipelineId);
  }

  /** Discards the draft and its dry runs (and the pipeline, if it was never saved). */
  @Delete(":pipelineId/draft")
  @HttpCode(204)
  discardDraft(@CurrentUser() user: AuthenticatedUser, @Param("pipelineId", ParseUUIDPipe) pipelineId: string): Promise<void> {
    return this.pipelines.discardDraft(user.userId, pipelineId);
  }

  /** M50-T12: one of its own slots becomes its App's, filled once for the App's pipelines. */
  @Post(":pipelineId/needs/:slot/app")
  moveSlotToApp(
    @CurrentUser() user: AuthenticatedUser,
    @Param("pipelineId", ParseUUIDPipe) pipelineId: string,
    @Param("slot") slot: string,
  ): Promise<PipelineDetailView> {
    return this.pipelines.moveSlotToApp(user.userId, pipelineId, slot);
  }

  @Post(":pipelineId/versions")
  addVersion(
    @CurrentUser() user: AuthenticatedUser,
    @Param("pipelineId", ParseUUIDPipe) pipelineId: string,
    @Body(new ZodBodyPipe(PipelineSourceSchema)) body: PipelineSourceRequest,
  ): Promise<PipelineDetailView> {
    return this.pipelines.addVersion(user.userId, pipelineId, body.source, { ...body.bindings });
  }

  @Get(":pipelineId/versions/:version")
  getVersion(
    @CurrentUser() user: AuthenticatedUser,
    @Param("pipelineId", ParseUUIDPipe) pipelineId: string,
    @Param("version", ParseIntPipe) version: number,
  ): Promise<PipelineVersionView> {
    return this.pipelines.getVersion(user.userId, pipelineId, version);
  }
}
