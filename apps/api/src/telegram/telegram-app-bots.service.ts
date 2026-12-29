import { SealKeys, sealIntegration } from "@realentity/storm-crypto";
import { appBotConfig, apps as appResources, Integrations, pipelines as pipelineResources } from "@realentity/storm-db";
import {
  deleteTelegramWebhook,
  sendTelegram,
  setTelegramWebhook,
  telegramBotName,
  type CompiledDefinition,
  type TelegramAppBotRequest,
  type TelegramAppBotSaved,
  type TelegramAppBotView,
  type TelegramTestView,
} from "@realentity/storm-shared";
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { AuthService } from "../auth/auth.service";
import { PrismaService } from "../database/prisma.service";
import { hintOf } from "../integrations/integrations.service";
import { commandOf, TelegramCommands } from "./telegram-commands";
import { TELEGRAM_FETCH } from "./telegram-notices";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const KIND = "TELEGRAM_APP_BOT" as const;
/** What an App bot keeps in `config`: nothing secret. */
type BotConfig = { appIds: string[]; defaultPipelineId: string | null; webhookUrl?: string | null };
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * M80: the App bots (Settings → Telegram → Bots, notes: telegram bots): bots of some Apps' own. Everything of an App
 * on one goes through it; Storm's own messages and commands stay on the Storm bot, whose chat and webhook secret they
 * share. An App is on one bot at most; a bot's default is a pipeline of its Apps with a Telegram command. Its token is
 * sealed as the Storm bot's, and a token or registering asks for the authenticator code again.
 */
@Injectable()
export class TelegramAppBots {
  constructor(
    private readonly prisma: PrismaService,
    private readonly keys: SealKeys,
    private readonly integrations: Integrations,
    private readonly auth: AuthService,
    private readonly commands: TelegramCommands,
    @Inject(TELEGRAM_FETCH) private readonly send: typeof fetch,
  ) {}

  async list(userId: string): Promise<TelegramAppBotView[]> {
    const rows = await this.prisma.client.integration.findMany({ where: { userId, kind: KIND }, orderBy: { dateCreated: "asc" } });
    return Promise.all(rows.map((row) => this.view(userId, row)));
  }

  async create(userId: string, body: TelegramAppBotRequest): Promise<TelegramAppBotSaved> {
    this.auth.checkCode(body.code);
    if (!body.botToken) throw new BadRequestException("The bot's token is needed to add it");
    const storm = await this.stormRow(userId);
    if (!storm?.ciphertext || !(storm.config as { chatId?: string }).chatId)
      throw new BadRequestException("Set up the Storm bot first: an App bot uses its chat and its webhook secret");
    await this.refuseKnownToken(userId, body.botToken, null);
    const name = await this.nameOf(body.botToken);
    const appIds = await this.checkApps(userId, null, body.appIds ?? []);
    const defaultPipelineId = await this.checkDefault(userId, appIds, body.defaultPipelineId ?? null);

    const botId = randomUUID();
    const config: BotConfig = { appIds, defaultPipelineId };
    const registered = body.register ? await this.register(userId, botId, body.botToken, body.register, config) : undefined;
    const row = await this.prisma.client.integration
      .create({
        data: {
          integrationId: botId,
          userId,
          kind: KIND,
          name,
          enabled: body.enabled ?? true,
          config,
          ...sealIntegration(this.keys, botId, body.botToken),
          secretHint: hintOf(body.botToken),
        },
      })
      .catch((error: unknown) => {
        throw (error as { code?: string }).code === "P2002" ? new ConflictException(`${name} is already added`) : error;
      });
    await this.changed(userId);
    return { ...(await this.view(userId, row)), ...(registered ? { registered } : {}) };
  }

  async update(userId: string, botId: string, body: TelegramAppBotRequest): Promise<TelegramAppBotSaved> {
    const existing = await this.row(userId, botId);
    if (body.botToken !== undefined || body.register !== undefined) this.auth.checkCode(body.code);
    const current = appBotConfig((existing.config ?? {}) as Record<string, unknown>);
    let name = existing.name;
    if (body.botToken) {
      await this.refuseKnownToken(userId, body.botToken, botId);
      name = await this.nameOf(body.botToken);
    }
    const appIds = body.appIds !== undefined ? await this.checkApps(userId, botId, body.appIds) : current.appIds;
    // The default is checked again whenever the Apps change: one left with an App the bot no longer has is refused.
    const wantedDefault = body.defaultPipelineId !== undefined ? body.defaultPipelineId : current.defaultPipelineId;
    const defaultPipelineId =
      body.defaultPipelineId !== undefined || body.appIds !== undefined ? await this.checkDefault(userId, appIds, wantedDefault) : wantedDefault;

    const config: BotConfig = { appIds, defaultPipelineId, webhookUrl: current.webhookUrl };
    const token = body.botToken ?? (await this.openToken(userId, botId));
    const registered = body.register ? await this.register(userId, botId, token, body.register, config) : undefined;
    const row = await this.prisma.client.integration
      .update({
        where: { integrationId: botId },
        data: {
          name,
          config,
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.botToken ? { ...sealIntegration(this.keys, botId, body.botToken), secretHint: hintOf(body.botToken) } : {}),
        },
      })
      .catch((error: unknown) => {
        throw (error as { code?: string }).code === "P2002" ? new ConflictException(`${name} is already added`) : error;
      });
    await this.changed(userId);
    return { ...(await this.view(userId, row)), ...(registered ? { registered } : {}) };
  }

  /** The token works (getMe), and a message from this bot reaches your chat (the Storm bot's). */
  async test(userId: string, botId: string): Promise<TelegramTestView> {
    await this.row(userId, botId);
    const token = await this.openToken(userId, botId);
    const chatId = (await this.integrations.telegram(userId)).chatId;
    if (!token || !chatId) return { ok: false, bot: null, error: "The Storm bot isn't set up or is off: an App bot uses its chat" };
    let name: string | null = null;
    try {
      name = await telegramBotName(token, this.send);
      await sendTelegram({ botToken: token, chatId }, "✅ Storm is connected: this is the test from Settings → Telegram → Bots.", this.send);
      return { ok: true, bot: name, error: null };
    } catch (error) {
      return { ok: false, bot: name, error: messageOf(error) };
    }
  }

  /** Removed with its token; its Apps are on the Storm bot again. Telegram is asked to stop posting its updates. */
  async remove(userId: string, botId: string): Promise<void> {
    const row = await this.row(userId, botId);
    const token = await this.openToken(userId, botId);
    if (token && appBotConfig((row.config ?? {}) as Record<string, unknown>).webhookUrl) await deleteTelegramWebhook(token, this.send).catch(() => undefined);
    await this.prisma.client.integration.delete({ where: { integrationId: botId } });
    await this.changed(userId);
  }

  /**
   * The Storm bot got a new webhook secret: each App bot whose webhook Storm registered is registered again with it, at
   * the same address, or its updates would be refused.
   */
  async reregister(userId: string, secret: string): Promise<{ bot: string; ok: boolean; error: string | null }[]> {
    const bots = (await this.integrations.telegramAppBots(userId)).filter((b) => b.webhookUrl && b.botToken);
    const results: { bot: string; ok: boolean; error: string | null }[] = [];
    for (const bot of bots) {
      try {
        await setTelegramWebhook(bot.botToken!, bot.webhookUrl!, secret, this.send);
        results.push({ bot: bot.name, ok: true, error: null });
      } catch (error) {
        results.push({ bot: bot.name, ok: false, error: messageOf(error) });
      }
    }
    return results;
  }

  /** The Storm bot's token can't be an App bot's too, nor two App bots one bot. */
  async refuseKnownToken(userId: string, token: string, botId: string | null): Promise<void> {
    // Read afresh: a token compared against a cached row could be one since removed.
    this.integrations.forget(userId);
    const rows = await this.integrations.of(userId);
    const known = rows.find((i) => (i.kind === "TELEGRAM" || i.kind === KIND) && i.integrationId !== botId && i.secret === token);
    if (known) throw new ConflictException(known.kind === "TELEGRAM" ? "This is the Storm bot's token: an App bot needs a bot of its own" : `This token is ${known.name}'s, already added`);
  }

  private async register(
    userId: string,
    botId: string,
    token: string | null,
    asked: NonNullable<TelegramAppBotRequest["register"]>,
    config: BotConfig,
  ): Promise<{ ok: boolean; error: string | null }> {
    const storm = await this.stormRow(userId);
    if (!storm?.secretHash) throw new BadRequestException("The Storm bot has no webhook secret yet: save it there first");
    const given = Buffer.from(sha256(asked.secret), "hex");
    if (!timingSafeEqual(given, Buffer.from(storm.secretHash, "hex"))) throw new BadRequestException("That isn't the Storm bot's webhook secret");
    const url = asked.url ?? (await this.defaultUrl(userId, botId, storm.config as { webhookUrl?: string }));
    try {
      if (!token) throw new Error("no bot token saved");
      await setTelegramWebhook(token, url, asked.secret, this.send);
      config.webhookUrl = url;
      return { ok: true, error: null };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  /** The Storm bot's address + /<botId>; without one, the hooks address + /telegram/<botId>. */
  private async defaultUrl(userId: string, botId: string, storm: { webhookUrl?: string }): Promise<string> {
    if (storm.webhookUrl) return `${storm.webhookUrl.replace(/\/+$/, "")}/${botId}`;
    const hooks = await this.integrations.hooksPublicUrl(userId);
    if (!hooks) throw new BadRequestException("No address to register at: give one, or save the hooks address first");
    return `${hooks.replace(/\/+$/, "")}/telegram/${botId}`;
  }

  /** The user's Apps, each once; one on another App bot is refused. */
  private async checkApps(userId: string, botId: string | null, wanted: string[]): Promise<string[]> {
    const appIds = [...new Set(wanted)];
    const others = await this.prisma.client.integration.findMany({ where: { userId, kind: KIND, ...(botId ? { integrationId: { not: botId } } : {}) } });
    for (const appId of appIds) {
      const app = await appResources.tryGet(this.prisma.client, { userId }, { kind: "app", id: appId }, { select: { appId: true, name: true } });
      if (!app) throw new BadRequestException(`No App ${appId}`);
      const other = others.find((o) => appBotConfig((o.config ?? {}) as Record<string, unknown>).appIds.includes(appId));
      if (other) throw new ConflictException(`${app.name} is already on ${other.name}: an App is on one bot`);
    }
    return appIds;
  }

  /** A pipeline of one of the bot's Apps, with a Telegram command; null, none. */
  private async checkDefault(userId: string, appIds: string[], pipelineId: string | null): Promise<string | null> {
    if (!pipelineId) return null;
    const saved = await pipelineResources.tryCurrent(this.prisma.client, { userId }, { kind: "pipeline", id: pipelineId });
    if (!saved || !appIds.includes(saved.pipeline.appId))
      throw new BadRequestException("The default must be a pipeline of one of the bot's Apps");
    if (!saved.version || !commandOf((saved.version.definition as unknown as CompiledDefinition).trigger ?? "manual"))
      throw new BadRequestException(`"${saved.pipeline.name}" has no Telegram command: the default must be a pipeline with one`);
    return pipelineId;
  }

  private async nameOf(token: string): Promise<string> {
    try {
      return await telegramBotName(token, this.send);
    } catch (error) {
      throw new BadRequestException(`The token didn't work: ${messageOf(error)}`);
    }
  }

  private async view(
    userId: string,
    row: { integrationId: string; name: string; enabled: boolean; config: unknown; secretHint: string | null; dateUpdated: Date },
  ): Promise<TelegramAppBotView> {
    const config = appBotConfig((row.config ?? {}) as Record<string, unknown>);
    const shown = await appResources.list(this.prisma.client, { userId }, { where: { appId: { in: config.appIds } }, select: { appId: true, name: true } });
    const saved = config.defaultPipelineId
      ? await pipelineResources.tryCurrent(this.prisma.client, { userId }, { kind: "pipeline", id: config.defaultPipelineId })
      : null;
    return {
      botId: row.integrationId,
      name: row.name,
      enabled: row.enabled,
      tokenHint: row.secretHint,
      apps: config.appIds.flatMap((appId) => shown.filter((a) => a.appId === appId)),
      defaultPipeline: saved
        ? {
            pipelineId: saved.pipeline.pipelineId,
            name: saved.pipeline.name,
            command: saved.version ? (commandOf((saved.version.definition as unknown as CompiledDefinition).trigger ?? "manual")?.command ?? null) : null,
          }
        : null,
      webhookUrl: config.webhookUrl,
      dateUpdated: row.dateUpdated.toISOString(),
    };
  }

  private async row(userId: string, botId: string) {
    const row = await this.prisma.client.integration.findFirst({ where: { integrationId: botId, userId, kind: KIND } });
    if (!row) throw new NotFoundException("No such bot");
    return row;
  }

  private stormRow(userId: string) {
    return this.prisma.client.integration.findFirst({ where: { userId, kind: "TELEGRAM" } });
  }

  private async openToken(userId: string, botId: string): Promise<string | null> {
    return (await this.integrations.of(userId)).find((i) => i.integrationId === botId)?.secret ?? null;
  }

  /** The senders read the bots again; the menus follow (M80-T3 makes them per bot). */
  private async changed(userId: string): Promise<void> {
    this.integrations.forget(userId);
    this.commands.forgetMenu();
    await this.commands.sync(userId);
  }
}
