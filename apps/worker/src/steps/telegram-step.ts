import { sendTelegram, type TelegramSource } from "@realentity/storm-shared";
import { reported } from "../runner/outside-requests";
import { type StepContext, type StepExecutor } from "../runner/step-executor";

export type { TelegramSource };

/** notify.telegram: a message to the user (their chat only, Settings → Telegram), through the Bot API. */
export class TelegramStep implements StepExecutor {
  readonly type = "notify.telegram";

  constructor(
    private readonly config: TelegramSource,
    private readonly send: typeof fetch = fetch,
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    // M75-T4: one outside request in the log: Telegram's Bot API, never the bot's token (it is in Telegram's path).
    const to = { connection: "https://api.telegram.org", method: "POST", path: "/sendMessage", using: [] };
    await reported(context, to, () => sendTelegram(this.config, `${context.dryRun ? "[Dry run] " : ""}${String(input.text)}`, this.send));
    return { sent: true };
  }
}
