import {
  AccessTokenCreateSchema,
  AccessTokenUpdateSchema,
  type AccessGrantChoiceView,
  type AccessLogEntryView,
  type AccessTokenMadeView,
  type AccessTokenView,
} from "@realentity/storm-shared";
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post } from "@nestjs/common";
import { type z } from "zod";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { AccessTokensService } from "./access-tokens.service";

/** M81: Settings → Access tokens. Session routes: a token never manages tokens. */
@Controller("access-tokens")
export class AccessTokensController {
  constructor(private readonly tokens: AccessTokensService) {}

  /** What a grant can name: the Apps and their types. Before `:accessTokenId`. */
  @Get("choices")
  choices(@CurrentUser() user: AuthenticatedUser): Promise<AccessGrantChoiceView[]> {
    return this.tokens.choices(user.userId);
  }

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<AccessTokenView[]> {
    return this.tokens.list(user.userId);
  }

  /** The new token's value is in this answer only. */
  @Post()
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(AccessTokenCreateSchema)) body: z.output<typeof AccessTokenCreateSchema>,
  ): Promise<AccessTokenMadeView> {
    return this.tokens.create(user.userId, body);
  }

  @Patch(":accessTokenId")
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param("accessTokenId", ParseUUIDPipe) accessTokenId: string,
    @Body(new ZodBodyPipe(AccessTokenUpdateSchema)) body: z.output<typeof AccessTokenUpdateSchema>,
  ): Promise<AccessTokenView> {
    return this.tokens.update(user.userId, accessTokenId, body);
  }

  @Post(":accessTokenId/revoke")
  @HttpCode(200)
  revoke(@CurrentUser() user: AuthenticatedUser, @Param("accessTokenId", ParseUUIDPipe) accessTokenId: string): Promise<AccessTokenView> {
    return this.tokens.revoke(user.userId, accessTokenId);
  }

  @Delete(":accessTokenId")
  @HttpCode(204)
  delete(@CurrentUser() user: AuthenticatedUser, @Param("accessTokenId", ParseUUIDPipe) accessTokenId: string): Promise<void> {
    return this.tokens.delete(user.userId, accessTokenId);
  }

  @Get(":accessTokenId/log")
  log(@CurrentUser() user: AuthenticatedUser, @Param("accessTokenId", ParseUUIDPipe) accessTokenId: string): Promise<AccessLogEntryView[]> {
    return this.tokens.log(user.userId, accessTokenId);
  }
}
