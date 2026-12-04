import {
  RestoreListQuerySchema,
  RestoreRequestSchema,
  type RestoreListQuery,
  type RestoreListView,
  type RestorePreviewView,
  type RestoreRequest,
} from "@realentity/storm-shared";
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { AppRestoreService } from "./app-restore.service";

/** M72-T7: an App and its pipelines restored to an earlier save, as a draft. */
@Controller("apps/:appId/restore")
export class AppRestoreController {
  constructor(private readonly restores: AppRestoreService) {}

  /** What it can be restored to, the latest first. */
  @Get()
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Query(new ZodBodyPipe(RestoreListQuerySchema)) query: RestoreListQuery,
  ): Promise<RestoreListView> {
    return this.restores.list(user.userId, appId, query);
  }

  /** What restoring one would change; nothing is written. */
  @Post("preview")
  @HttpCode(200)
  preview(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Body(new ZodBodyPipe(RestoreRequestSchema)) body: RestoreRequest,
  ): Promise<RestorePreviewView> {
    return this.restores.preview(user.userId, appId, body);
  }

  /** Opens it as the App's draft, to be saved with Save all. */
  @Post()
  restore(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Body(new ZodBodyPipe(RestoreRequestSchema)) body: RestoreRequest,
  ): Promise<{ draftId: string }> {
    return this.restores.restore(user.userId, appId, body);
  }
}
