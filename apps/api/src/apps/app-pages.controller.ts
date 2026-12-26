import {
  AppListQuerySchema,
  AppPreviewRequestSchema,
  AppReportQuerySchema,
  EntityValuesRequestSchema,
  MoveStageRequestSchema,
  PageActionRequestSchema,
  PinAppRequestSchema,
  type AppEntityView,
  type AppListQueryParsed,
  type AppUseChoiceView,
  type AppListView,
  type AppMenuItem,
  type AppPreviewRequest,
  type AppPreviewView,
  type AppReportQuery,
  type AppReportView,
  type EntityValuesRequest,
  type MoveStageRequest,
  type PageActionRequest,
  type PinAppRequest,
  type RunDetailView,
} from "@realentity/storm-shared";
import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, StreamableFile } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { AppPagesService } from "./app-pages.service";
import { TypeItemsService } from "./type-items.service";
import { EntityActionsService } from "./entity-actions.service";

/** An App's pages (M31): the menu, a type's list, an entity's page. Registered before AppsController: /apps/menu. */
@Controller("apps")
export class AppPagesController {
  constructor(
    private readonly pages: AppPagesService,
    private readonly items: TypeItemsService,
    private readonly actions: EntityActionsService,
  ) {}

  @Get("menu")
  menu(@CurrentUser() user: AuthenticatedUser): Promise<AppMenuItem[]> {
    return this.pages.menu(user.userId);
  }

  /** Pinned to the sidebar, or taken off it. */
  @Put(":appId/pinned")
  @HttpCode(204)
  pin(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Body(new ZodBodyPipe(PinAppRequestSchema)) body: PinAppRequest,
  ): Promise<void> {
    return this.pages.pin(user.userId, appId, body.pinned);
  }

  /** M37-T2: a page of a draft App, with the App's entities or a sample; nothing is saved. */
  @Post("preview")
  @HttpCode(200)
  preview(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(AppPreviewRequestSchema)) body: AppPreviewRequest,
  ): Promise<AppPreviewView> {
    return this.pages.preview(user.userId, body);
  }

  /** A type's report over the last `days` ("all": all time; left out: the page's first period). */
  @Get(":appId/reports/:type")
  report(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Query(new ZodBodyPipe(AppReportQuerySchema)) query: AppReportQuery,
  ): Promise<AppReportView> {
    return this.pages.report(user.userId, appId, type, query.days);
  }

  @Get(":appId/pages/:type")
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Query(new ZodBodyPipe(AppListQuerySchema)) query: AppListQueryParsed,
  ): Promise<AppListView | StreamableFile> {
    if (query.format !== "csv") return this.items.list(user.userId, appId, type, query);
    // M68-T4: the same list as CSV, a download.
    const { name, text } = await this.items.csv(user.userId, appId, type, query);
    return new StreamableFile(Buffer.from(text, "utf8"), { type: "text/csv; charset=utf-8", disposition: `attachment; filename="${name}"` });
  }

  /** M76-T3: a select's choices on a form (`match`: the form's value of the field it matches). */
  @Get(":appId/choices/:type/:field")
  choices(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Param("field") field: string,
    @Query("match") match?: string,
  ): Promise<AppUseChoiceView[]> {
    return this.pages.fieldChoices(user.userId, appId, type, field, match);
  }

  @Get(":appId/pages/:type/:key")
  entity(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Param("key") key: string,
  ): Promise<AppEntityView> {
    return this.pages.entity(user.userId, appId, type, key);
  }

  /** M32: an entity of a type the user writes (mine), from its list's form. */
  @Post(":appId/pages/:type")
  async create(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Body(new ZodBodyPipe(EntityValuesRequestSchema)) body: EntityValuesRequest,
  ): Promise<AppEntityView> {
    const key = await this.actions.create(user.userId, appId, type, body.values);
    return this.pages.entity(user.userId, appId, type, key);
  }

  /** M32: the user's fields on its form. */
  @Put(":appId/pages/:type/:key/values")
  async saveValues(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Param("key") key: string,
    @Body(new ZodBodyPipe(EntityValuesRequestSchema)) body: EntityValuesRequest,
  ): Promise<AppEntityView> {
    await this.actions.saveValues(user.userId, appId, type, key, body.values);
    return this.pages.entity(user.userId, appId, type, key);
  }

  /** M32: its stage, moved. */
  @Put(":appId/pages/:type/:key/stage")
  async move(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Param("key") key: string,
    @Body(new ZodBodyPipe(MoveStageRequestSchema)) body: MoveStageRequest,
  ): Promise<AppEntityView> {
    await this.actions.move(user.userId, appId, type, key, body.to);
    return this.pages.entity(user.userId, appId, type, key);
  }

  @Delete(":appId/pages/:type/:key")
  @HttpCode(204)
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Param("key") key: string,
    // M55: delete it although others point at it (asked first: answered 409 with what points at it).
    @Query("force") force?: string,
  ): Promise<void> {
    return this.actions.remove(user.userId, appId, type, key, force === "true");
  }

  /** M32: a list's button (no key) or an entity's; queues a run, like starting it by hand. */
  @Post(":appId/actions/:type/:index")
  @HttpCode(202)
  act(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("type") type: string,
    @Param("index", ParseIntPipe) index: number,
    @Body(new ZodBodyPipe(PageActionRequestSchema)) body: PageActionRequest,
  ): Promise<RunDetailView> {
    return this.actions.act(user.userId, appId, type, index, body.key);
  }
}
