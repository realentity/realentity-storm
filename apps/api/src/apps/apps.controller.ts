import {
  type AppMapView,
  AddFieldRequestSchema,
  AppCheckRequestSchema,
  AppImportRequestSchema,
  DraftTypeRequestSchema,
  DraftTypeSampleRequestSchema,
  EntityQuerySchema,
  PauseAppRequestSchema,
  PreviewDataActionSchema,
  RunDataActionSchema,
  SaveAppRequestSchema,
  type AddFieldRequest,
  type AppCheckRequest,
  type AppCheckView,
  type AppDetailView,
  type AppDriftView,
  type AppImportRequest,
  type AppImportResult,
  type AppSummaryView,
  type DraftTypeRequest,
  type DraftTypeSampleRequest,
  type DraftTypeView,
  type EntityListView,
  type EntityQuery,
  type PauseAppRequest,
  type PreviewDataActionRequest,
  type RunDataActionRequest,
  type DataActionPreview,
  type SaveAppRequest,
  isSystemAppKey,
  type SystemAppView,
} from "@realentity/storm-shared";
import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { AppDataActionsService } from "./app-data-actions.service";
import { AppImportsService } from "./app-imports.service";
import { AppsService } from "./apps.service";

/** Apps (M30): their definitions and versions, the entities of their types, a type drafted from a run. */
@Controller("apps")
export class AppsController {
  constructor(
    private readonly apps: AppsService,
    private readonly imports: AppImportsService,
    private readonly data: AppDataActionsService,
  ) {}

  /** M72-T7e: what a data action would change, nothing changed. */
  @Post(":appId/data/preview")
  @HttpCode(200)
  previewData(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Body(new ZodBodyPipe(PreviewDataActionSchema)) body: PreviewDataActionRequest,
  ): Promise<DataActionPreview> {
    return this.data.preview(user.userId, appId, body.action);
  }

  /** M72-T7e: a data action done, after the yes to what its preview said. */
  @Post(":appId/data")
  @HttpCode(200)
  runData(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Body(new ZodBodyPipe(RunDataActionSchema)) body: RunDataActionRequest,
  ): Promise<DataActionPreview> {
    return this.data.run(user.userId, appId, body);
  }

  /** M33: what a hand-built page kept, moved into this App. */
  @Post(":appId/import")
  move(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Body(new ZodBodyPipe(AppImportRequestSchema)) body: AppImportRequest,
  ): Promise<AppImportResult> {
    return this.imports.move(user.userId, appId, body);
  }

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<AppSummaryView[]> {
    return this.apps.list(user.userId);
  }

  @Post()
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(SaveAppRequestSchema)) body: SaveAppRequest,
  ): Promise<AppDetailView> {
    return this.apps.create(user.userId, body.source, body.bindings?.pipelines);
  }

  /** M35-T1: a draft App checked while it is edited; nothing is saved. */
  @Post("check")
  check(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(AppCheckRequestSchema)) body: AppCheckRequest,
  ): Promise<AppCheckView> {
    return this.apps.check(user.userId, body);
  }

  @Post("draft-type")
  draftType(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(DraftTypeRequestSchema)) body: DraftTypeRequest,
  ): Promise<DraftTypeView> {
    return this.apps.draftType(user.userId, body);
  }

  /** M35-T4: a type drafted from a pasted sample. */
  @Post("draft-type/sample")
  draftTypeFromSample(@Body(new ZodBodyPipe(DraftTypeSampleRequestSchema)) body: DraftTypeSampleRequest): DraftTypeView {
    return this.apps.draftTypeFromSample(body.sample);
  }

  /** M77-T2b: one of Storm's own Apps (`topics`, `site_recipes`, `daily_digest`), for its page. */
  @Get("system/:key")
  system(@CurrentUser() user: AuthenticatedUser, @Param("key") key: string): Promise<SystemAppView> {
    if (!isSystemAppKey(key)) throw new NotFoundException(`Storm has no App "${key}" of its own`);
    return this.apps.system(user.userId, key);
  }

  /** M37-T4: how the App and its pipelines connect. */
  @Get(":appId/map")
  map(@CurrentUser() user: AuthenticatedUser, @Param("appId", ParseUUIDPipe) appId: string): Promise<AppMapView> {
    return this.apps.map(user.userId, appId);
  }

  /** Deletes the App with its versions and entities; 409 while pipelines belong to it. */
  @Delete(":appId")
  @HttpCode(204)
  remove(@CurrentUser() user: AuthenticatedUser, @Param("appId", ParseUUIDPipe) appId: string): Promise<void> {
    return this.apps.remove(user.userId, appId);
  }

  @Get(":appId")
  get(@CurrentUser() user: AuthenticatedUser, @Param("appId", ParseUUIDPipe) appId: string): Promise<AppDetailView> {
    return this.apps.get(user.userId, appId);
  }

  /** M72-T7e: paused, or resumed. */
  @Put(":appId/paused")
  pause(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Body(new ZodBodyPipe(PauseAppRequestSchema)) body: PauseAppRequest,
  ): Promise<AppDetailView> {
    return this.apps.pause(user.userId, appId, body.paused);
  }

  @Put(":appId")
  save(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Body(new ZodBodyPipe(SaveAppRequestSchema)) body: SaveAppRequest,
  ): Promise<AppDetailView> {
    return this.apps.save(user.userId, appId, body.source, { pipelines: body.bindings?.pipelines });
  }

  /** M34-T4: fields the entities have that their types don't name. */
  @Get(":appId/drift")
  drift(@CurrentUser() user: AuthenticatedUser, @Param("appId", ParseUUIDPipe) appId: string): Promise<AppDriftView[]> {
    return this.apps.drift(user.userId, appId);
  }

  @Post(":appId/drift")
  addField(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Body(new ZodBodyPipe(AddFieldRequestSchema)) body: AddFieldRequest,
  ): Promise<AppDetailView> {
    return this.apps.addField(user.userId, appId, body);
  }

  @Get(":appId/types/:type/entities")
  entities(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Query(new ZodBodyPipe(EntityQuerySchema)) query: EntityQuery,
  ): Promise<EntityListView> {
    return this.apps.entities(user.userId, appId, type, query);
  }
}
