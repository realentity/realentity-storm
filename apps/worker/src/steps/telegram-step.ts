import { sendTelegram, type TelegramConfig, type TelegramSource } from "@realentity/storm-shared";
import { reported } from "../runner/outside-requests";
import { type StepContext, type StepExecutor } from "../runner/step-executor";

export type { TelegramSource };

/**
 * notify.telegram: a message to the user (their chat only, Settings → Telegram), through the Bot API. M80: through the
 * bot of the run's App (`forApp`): an App bot of its own while that is on, else the Storm bot.
 */
export class TelegramStep implements StepExecutor {
  readonly type = "notify.telegram";

  constructor(
    private readonly config: TelegramSource,
    private readonly send: typeof fetch = fetch,
    private readonly forApp?: (appId: string, userId: string) => Promise<TelegramConfig>,
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    // M75-T4: one outside request in the log: Telegram's Bot API, never the bot's token (it is in Telegram's path).
    const to = { connection: "https://api.telegram.org", method: "POST", path: "/sendMessage", using: [] };
    const { appId } = context;
    const bot: TelegramSource = this.forApp && appId ? () => this.forApp!(appId, context.userId) : this.config;
    await reported(context, to, () => sendTelegram(bot, `${context.dryRun ? "[Dry run] " : ""}${String(input.text)}`, this.send));
    return { sent: true };
  }
}
