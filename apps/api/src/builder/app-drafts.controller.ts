import {
  AddAppDraftVersionSchema,
  SaveAppDraftSchema,
  type AddAppDraftVersionRequest,
  type AppDraftSummaryView,
  type AppDraftView,
  type SaveAppDraftRequest,
} from "@realentity/storm-shared";
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { AppDraftsService } from "./app-drafts.service";

/** M72-T2: the user's App drafts: what was changed and not saved yet, one per App. */
@Controller("app-drafts")
export class AppDraftsController {
  constructor(private readonly drafts: AppDraftsService) {}

  /** The open ones, the latest changed first. */
  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<AppDraftSummaryView[]> {
    return this.drafts.list(user.userId);
  }

  @Get(":draftId")
  get(@CurrentUser() user: AuthenticatedUser, @Param("draftId", ParseUUIDPipe) draftId: string): Promise<AppDraftView> {
    return this.drafts.get(user.userId, draftId);
  }

  /** A change made by hand (the designer), as its next version. */
  @Post(":draftId/versions")
  async addVersion(
    @CurrentUser() user: AuthenticatedUser,
    @Param("draftId", ParseUUIDPipe) draftId: string,
    @Body(new ZodBodyPipe(AddAppDraftVersionSchema)) body: AddAppDraftVersionRequest,
  ): Promise<AppDraftView> {
    await this.drafts.addVersion(user.userId, draftId, body.source);
    return this.drafts.get(user.userId, draftId);
  }

  /** Saves its latest version, whole; asks first when the saved App changed since it began, another App's use would break, or it removes something or its data loses by it. */
  @Post(":draftId/save")
  async save(
    @CurrentUser() user: AuthenticatedUser,
    @Param("draftId", ParseUUIDPipe) draftId: string,
    @Body(new ZodBodyPipe(SaveAppDraftSchema.default({ overChanges: false, breakUses: false, losses: [], choices: {} }))) body: SaveAppDraftRequest,
  ): Promise<AppDraftView> {
    await this.drafts.save(user.userId, draftId, body, null);
    return this.drafts.get(user.userId, draftId);
  }

  /** No longer open, and kept: never deleted. */
  @Post(":draftId/discard")
  @HttpCode(204)
  discard(@CurrentUser() user: AuthenticatedUser, @Param("draftId", ParseUUIDPipe) draftId: string): Promise<void> {
    return this.drafts.discard(user.userId, draftId);
  }
}
