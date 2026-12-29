import {
  TelegramAppBotSchema,
  TelegramConnectionSchema,
  type TelegramAppBotRequest,
  type TelegramAppBotSaved,
  type TelegramAppBotView,
  type TelegramCommandsView,
  type TelegramConnectionRequest,
  type TelegramConnectionSaved,
  type TelegramConnectionView,
  type TelegramTestView,
} from "@realentity/storm-shared";
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { TelegramAppBots } from "./telegram-app-bots.service";
import { TelegramCommands } from "./telegram-commands";
import { TelegramConnection } from "./telegram-connection.service";

/** The Storm bot as Settings shows it. */
@Controller("telegram")
export class TelegramController {
  constructor(
    private readonly commands: TelegramCommands,
    private readonly connection: TelegramConnection,
    private readonly appBots: TelegramAppBots,
  ) {}

  /** M49: every command, Storm's own and the pipelines' (off ones too). */
  @Get("commands")
  list(@CurrentUser() user: AuthenticatedUser): Promise<TelegramCommandsView> {
    return this.commands.list(user.userId);
  }

  /** M63: the bot's token (only its hint), your chat id, the webhook. */
  @Get("connection")
  get(@CurrentUser() user: AuthenticatedUser): Promise<TelegramConnectionView> {
    return this.connection.get(user.userId);
  }

  @Put("connection")
  save(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(TelegramConnectionSchema)) body: TelegramConnectionRequest,
  ): Promise<TelegramConnectionSaved> {
    return this.connection.save(user.userId, body);
  }

  @Post("connection/test")
  @HttpCode(200)
  test(@CurrentUser() user: AuthenticatedUser): Promise<TelegramTestView> {
    return this.connection.test(user.userId);
  }

  @Delete("connection")
  @HttpCode(204)
  remove(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    return this.connection.remove(user.userId);
  }

  /** M80: the App bots (Settings → Telegram → Bots). */
  @Get("bots")
  listBots(@CurrentUser() user: AuthenticatedUser): Promise<TelegramAppBotView[]> {
    return this.appBots.list(user.userId);
  }

  @Post("bots")
  addBot(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodBodyPipe(TelegramAppBotSchema)) body: TelegramAppBotRequest,
  ): Promise<TelegramAppBotSaved> {
    return this.appBots.create(user.userId, body);
  }

  @Put("bots/:botId")
  saveBot(
    @CurrentUser() user: AuthenticatedUser,
    @Param("botId", ParseUUIDPipe) botId: string,
    @Body(new ZodBodyPipe(TelegramAppBotSchema)) body: TelegramAppBotRequest,
  ): Promise<TelegramAppBotSaved> {
    return this.appBots.update(user.userId, botId, body);
  }

  @Post("bots/:botId/test")
  @HttpCode(200)
  testBot(@CurrentUser() user: AuthenticatedUser, @Param("botId", ParseUUIDPipe) botId: string): Promise<TelegramTestView> {
    return this.appBots.test(user.userId, botId);
  }

  @Delete("bots/:botId")
  @HttpCode(204)
  removeBot(@CurrentUser() user: AuthenticatedUser, @Param("botId", ParseUUIDPipe) botId: string): Promise<void> {
    return this.appBots.remove(user.userId, botId);
  }
}
