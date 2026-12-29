import {
  BUILT_IN_COMMANDS,
  deleteTelegramCommands,
  isEventTrigger,
  setTelegramCommands,
  type CompiledDefinition,
  type TelegramCommandsView,
  type TelegramSource,
  type Trigger,
} from "@realentity/storm-shared";
import { Integrations, pipelines as pipelineResources, type TelegramAppBot } from "@realentity/storm-db";
import { Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import { PrismaService } from "../database/prisma.service";
import { TelegramNotices } from "./telegram-notices";

/** A pipeline's command in the registry. */
export interface PipelineCommand {
  command: string;
  description: string;
  pipelineId: string;
  pipelineVersionId: string;
  name: string;
  /** M80: its App: the bot it answers on is that App's. */
  appId: string;
}

/** The command a trigger answers to (M49), if it is a telegram.command. */
export function commandOf(trigger: Trigger): { command: string; description?: string } | null {
  return isEventTrigger(trigger) && trigger.on === "telegram.command"
    ? { command: trigger.command, description: trigger.description }
    : null;
}

/**
 * M49: the Storm bot's commands, in one place: its own (/run, /inbox, …) and those of the pipelines that are on with a
 * telegram.command trigger. A command is one pipeline's: switching on (or saving, while on) a second with the same is
 * refused, with a name to use instead. The bot's menu (setMyCommands) follows the registry.
 */
@Injectable()
export class TelegramCommands implements OnApplicationBootstrap {
  private readonly logger = new Logger(TelegramCommands.name);
  /** The menu last sent to each bot ("storm", or an App bot's id): sent again only when it changes. */
  private readonly sent = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly notices: TelegramNotices,
    private readonly integrations: Integrations,
  ) {}

  /** M80: the App bots that answer now (on, with a token): an App on one has its commands there only. */
  async appBots(userId: string): Promise<TelegramAppBot[]> {
    return (await this.integrations.telegramAppBots(userId)).filter((b) => b.enabled && b.botToken);
  }

  async onApplicationBootstrap(): Promise<void> {
    const users = await this.prisma.client.user.findMany({ select: { userId: true } }).catch(() => []);
    for (const { userId } of users) await this.sync(userId);
  }

  /** The commands of the user's pipelines that are on. */
  async registry(userId: string): Promise<PipelineCommand[]> {
    return (await this.ofPipelines(userId, true)).map(({ enabled: _enabled, ...command }) => command);
  }

  /**
   * Every command, as Settings lists them: Storm's own, then the pipelines' by command, those that are off too (each
   * answers only once on), with the pipeline that has it now when one that is off can't have it.
   */
  async list(userId: string): Promise<TelegramCommandsView> {
    const pipelines = await this.ofPipelines(userId, false);
    const bots = await this.appBots(userId);
    const own = BUILT_IN_COMMANDS.filter((c) => c.command !== "start").map((c) => ({ ...c, pipeline: null, answers: true, takenBy: null, bot: null }));
    const theirs = pipelines
      .map((p) => ({
        command: p.command,
        description: p.description,
        pipeline: { pipelineId: p.pipelineId, name: p.name, enabled: p.enabled, appId: p.appId },
        answers: p.enabled,
        takenBy: p.enabled ? null : (pipelines.find((o) => o.enabled && o.command === p.command)?.name ?? null),
        bot: bots.find((b) => b.appIds.includes(p.appId))?.name ?? null,
      }))
      .sort(
        (a, b) =>
          a.command.localeCompare(b.command) || Number(b.answers) - Number(a.answers) || a.pipeline.name.localeCompare(b.pipeline.name),
      );
    return { configured: await this.notices.configured(), commands: [...own, ...theirs] };
  }

  /** The commands of the user's pipelines; only those that are on, or all. */
  private async ofPipelines(userId: string, onlyOn: boolean): Promise<(PipelineCommand & { enabled: boolean })[]> {
    const saved = await pipelineResources.listCurrent(
      this.prisma.client,
      { userId },
      {
        where: onlyOn ? { enabled: true } : {},
        orderBy: { name: "asc" },
      },
    );
    return saved.flatMap(({ pipeline: p, version }) => {
      const command = commandOf((version.definition as unknown as CompiledDefinition).trigger ?? "manual");
      return command
        ? [
            {
              command: command.command,
              description: command.description ?? p.name,
              pipelineId: p.pipelineId,
              pipelineVersionId: p.currentVersionId!,
              name: p.name,
              appId: p.appId,
              enabled: p.enabled,
            },
          ]
        : [];
    });
  }

  /** The pipeline a command starts, if any. */
  async find(userId: string, command: string): Promise<PipelineCommand | undefined> {
    return (await this.registry(userId)).find((c) => c.command === command);
  }

  /**
   * Why this pipeline, on with this definition, can't have its command: another pipeline that is on has it. Null: it
   * can (or it has none). Says a name to use instead: the App's (or the pipeline's) name before it.
   */
  async clash(
    userId: string,
    pipelineId: string,
    definition: Pick<CompiledDefinition, "trigger" | "app" | "title">,
  ): Promise<string | null> {
    const wanted = commandOf(definition.trigger);
    if (!wanted) return null;
    const taken = (await this.registry(userId)).find((c) => c.command === wanted.command && c.pipelineId !== pipelineId);
    if (!taken) return null;
    const prefix = (definition.app ?? definition.title)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
    const instead = `${prefix}_${wanted.command}`.slice(0, 32);
    return `/${wanted.command} is already "${taken.name}"'s command: switch that one off, or give this one another, e.g. ${instead}`;
  }

  /** M63: another bot or chat was saved: the next sync sends the menus again. */
  forgetMenu(): void {
    this.sent.clear();
  }

  /**
   * The bots' menus, as the registry is now: the Storm bot's own commands, then the pipelines' whose App isn't on an App
   * bot; each App bot's, its Apps' commands (none: its menu taken away). Never throws.
   */
  async sync(userId: string): Promise<void> {
    if (!(await this.notices.configured())) return;
    let registry: PipelineCommand[];
    let bots: TelegramAppBot[];
    try {
      [registry, bots] = await Promise.all([this.registry(userId), this.appBots(userId)]);
    } catch (error) {
      this.logger.warn(`The bots' menus weren't updated: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const onBot = (c: PipelineCommand) => bots.some((b) => b.appIds.includes(c.appId));
    await this.send("storm", "the Storm bot", this.notices.config, [...BUILT_IN_COMMANDS.filter((c) => c.command !== "start"), ...registry.filter((c) => !onBot(c))]);
    const { chatId } = await this.integrations.telegram(userId);
    for (const bot of bots)
      await this.send(bot.botId, bot.name, { botToken: bot.botToken!, chatId }, registry.filter((c) => bot.appIds.includes(c.appId)));
  }

  private async send(key: string, name: string, config: TelegramSource, commands: readonly { command: string; description: string }[]): Promise<void> {
    const menu = JSON.stringify(commands.map((c) => ({ command: c.command, description: c.description })));
    if (menu === this.sent.get(key)) return;
    try {
      if (commands.length === 0) await deleteTelegramCommands(config, this.notices.send);
      else await setTelegramCommands(config, commands, this.notices.send);
      this.sent.set(key, menu);
    } catch (error) {
      this.logger.warn(`${name}'s menu wasn't updated: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
