import {
  answerTelegramCallback,
  decidedMessage,
  editTelegramMessage,
  hashMatches,
  parseBatchCallback,
  parseProposalCallback,
  proposalMessage,
  sendTelegramMessage,
  sendTelegramTyping,
  type ServerEnv,
  shownPipeline,
  type TargetView,
  telegramConfig,
  type TelegramConfig,
  type TelegramMessage,
} from "@realentity/storm-shared";
import { batchHash } from "@realentity/storm-crypto";
import { apps as appResources, Integrations, PIPELINE_SHOWN, pipelines as pipelineResources, type TelegramAppBot } from "@realentity/storm-db";
import { HttpException, Inject, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { SERVER_ENV } from "../config/server-env";
import { ControlsService } from "../controls/controls.service";
import { PrismaService } from "../database/prisma.service";
import { FactsService } from "../facts/facts.service";
import { ProposalsService } from "../proposals/proposals.service";
import { RunsService } from "../runs/runs.service";
import { parseBuilderCallback, TelegramBuilder } from "./telegram-builder";
import { TelegramCommands, type PipelineCommand } from "./telegram-commands";
import { forTelegram, TELEGRAM_PROPOSAL_INCLUDE, TelegramNotices, telegramSenders } from "./telegram-notices";

/** A command sent while the bot couldn't be reached arrives late; older than this, it's dropped. */
const MAX_COMMAND_AGE_SECONDS = 300;
/** /inbox sends this many proposals with their buttons; more get a list. */
const ONE_BY_ONE = 5;
/** Telegram shows "typing…" for about five seconds: renewed while the builder works. */
const TYPING_EVERY_MS = 4_000;

const Chat = z.object({ id: z.number(), type: z.string() });
const UpdateSchema = z.object({
  update_id: z.number(),
  message: z
    .object({
      message_id: z.number(),
      from: z.object({ id: z.number() }).optional(),
      chat: Chat,
      date: z.number(),
      text: z.string().optional(),
      /** M49: a photo's or a file's caption: a command with it (/paper Washing machine). */
      caption: z.string().optional(),
      /** M49: a photo, in its sizes (the largest last). */
      photo: z.array(z.object({ file_id: z.string(), file_size: z.number().optional() })).optional(),
      /** M49: a file sent as a document (a PDF, a photo sent uncompressed). */
      document: z
        .object({
          file_id: z.string(),
          file_name: z.string().optional(),
          mime_type: z.string().optional(),
          file_size: z.number().optional(),
        })
        .optional(),
      /** A reply: to a question Storm asked (M15-T3), it is the answer. */
      reply_to_message: z.object({ message_id: z.number() }).optional(),
    })
    .optional(),
  callback_query: z
    .object({
      id: z.string(),
      from: z.object({ id: z.number() }),
      message: z.object({ message_id: z.number(), chat: Chat }).optional(),
      data: z.string().optional(),
    })
    .optional(),
});
type Update = z.infer<typeof UpdateSchema>;

const HELP = [
  "Storm bot:",
  "/run <pipeline>: start a pipeline, by its title or acronym",
  "/status: what runs, what waits",
  "/inbox: the proposals waiting for you",
  "/pause: kill switch on (nothing runs or acts)",
  "/resume: kill switch off",
  "/new: a new chat with the pipeline builder",
  "/edit <pipeline>: change a pipeline with the builder",
];
const BUILDER_HELP = "Anything else goes to the pipeline builder: say what a pipeline should do.";

/**
 * The Storm bot, inbound (M12-T3/T4): commands and buttons from the user's private chat only (its chat id in
 * Settings → Telegram is their user id); anything else is ignored without an answer. The single user of this instance is APP_ADMIN_EMAIL.
 */
@Injectable()
export class TelegramBot {
  private readonly logger = new Logger(TelegramBot.name);
  /** The chat id saved in Settings → Telegram, as of the update being handled (M63). */
  private ownerId: number | null = null;
  /** Builder turns answering in the background. */
  private readonly working = new Set<Promise<void>>();

  constructor(
    @Inject(SERVER_ENV) private readonly env: ServerEnv,
    private readonly prisma: PrismaService,
    private readonly proposals: ProposalsService,
    private readonly runs: RunsService,
    private readonly controls: ControlsService,
    private readonly notices: TelegramNotices,
    private readonly facts: FactsService,
    private readonly builder: TelegramBuilder,
    private readonly commands: TelegramCommands,
    private readonly integrations: Integrations,
  ) {}

  /** M80: an App bot by its id, while it is on with a token and the Storm bot is set up and on; else null (404). */
  async appBot(botId: string): Promise<TelegramAppBot | null> {
    const storm = await this.integrations.telegram();
    if (!storm.botToken || !storm.chatId) return null;
    return (await this.integrations.telegramAppBots()).find((b) => b.botId === botId && b.enabled && b.botToken) ?? null;
  }

  /**
   * M80: an update to an App bot. It takes its Apps' commands only, and a message or a file without a command as its
   * default command; anything else gets its commands and "the rest is on the Storm bot", never the builder. Its buttons
   * (none but links) and replies are not Storm's questions: questions are asked on the Storm bot.
   */
  async handleAppBot(raw: unknown, bot: TelegramAppBot, now = new Date()): Promise<void> {
    const parsed = UpdateSchema.safeParse(raw);
    if (!parsed.success) return;
    const { chatId } = await this.integrations.telegram();
    if (!chatId || !bot.botToken) return;
    const owner = Number(chatId);
    const config: TelegramConfig = { botToken: bot.botToken, chatId };
    const say = (message: string | TelegramMessage) =>
      sendTelegramMessage(config, typeof message === "string" ? { text: message } : message, this.notices.send);
    const update = parsed.data;
    try {
      if (update.callback_query) {
        if (isMine(owner, update.callback_query.from, update.callback_query.message?.chat))
          await answerTelegramCallback(config, update.callback_query.id, "Open it on the Storm bot", this.notices.send);
        return;
      }
      const message = update.message;
      if (!message || !isMine(owner, message.from, message.chat)) return;
      if (now.getTime() / 1000 - message.date > MAX_COMMAND_AGE_SECONDS) return;
      const userId = await this.userId();
      const text = (message.text ?? message.caption ?? "").trim();
      const [word = ""] = text.split(/\s+/);
      const theirs = (await this.commands.registry(userId)).filter((c) => bot.appIds.includes(c.appId));
      const file = fileOf(message);
      const sent = { file: file && { ...file, botId: bot.botId }, message };
      if (text.startsWith("/")) {
        const command = word.toLowerCase().replace(/@\w+$/, "").slice(1);
        const pipeline = theirs.find((c) => c.command === command);
        if (pipeline) return this.byCommand(userId, pipeline, { ...sent, command, text: text.slice(word.length).trim() }, say);
        await say(appBotHelp(bot, theirs, command === "start" || command === "help" ? null : command));
        return;
      }
      const fallback = theirs.find((c) => c.pipelineId === bot.defaultPipelineId);
      if (fallback) return this.byCommand(userId, fallback, { ...sent, command: fallback.command, text }, say);
      await say(appBotHelp(bot, theirs, null));
    } catch (error) {
      this.logger.warn(`Telegram update ${update.update_id} to ${bot.name} not handled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Whatever Telegram sent. Never throws: Telegram would send it again. */
  async handle(raw: unknown, now = new Date()): Promise<void> {
    const parsed = UpdateSchema.safeParse(raw);
    if (!parsed.success) return;
    const { botToken, chatId } = await telegramConfig(this.notices.config).catch(() => ({ botToken: undefined, chatId: undefined }));
    this.ownerId = botToken && chatId ? Number(chatId) : null;
    if (this.ownerId === null) return;
    const update = parsed.data;
    try {
      if (update.callback_query) await this.button(update.callback_query);
      else if (update.message) await this.command(update.message, now);
    } catch (error) {
      this.logger.warn(`Telegram update ${update.update_id} not handled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Until every builder turn started so far has answered (tests, shutdown). */
  async settled(): Promise<void> {
    while (this.working.size > 0) await Promise.all([...this.working]);
  }

  private mine(from: { id: number } | undefined, chat: { id: number; type: string } | undefined): boolean {
    return this.ownerId !== null && isMine(this.ownerId, from, chat);
  }

  private async command(message: NonNullable<Update["message"]>, now: Date): Promise<void> {
    if (!this.mine(message.from, message.chat)) return;
    if (message.reply_to_message && message.text && !message.text.startsWith("/")) {
      if (await this.answer(message.reply_to_message.message_id, message.text)) return;
    }
    if (now.getTime() / 1000 - message.date > MAX_COMMAND_AGE_SECONDS) return;
    const text = (message.text ?? message.caption ?? "").trim();
    const [word = "", ...rest] = text.split(/\s+/);
    const command = word.toLowerCase().replace(/@\w+$/, "");
    const userId = await this.userId();
    const file = fileOf(message);
    if (file && !text.startsWith("/"))
      return this.tell("Send it with a command as its caption, e.g. /paper Washing machine. /help says which there are.");
    if (text && !text.startsWith("/")) return this.talk(userId, text);
    switch (command) {
      case "/new":
        await this.builder.forget(userId);
        return this.tell("New chat with the pipeline builder: say what the pipeline should do.");
      case "/edit":
        return this.editPipeline(userId, rest.join(" "));
      case "/run":
        return this.run(userId, rest.join(" "));
      case "/status":
        return this.status(userId);
      case "/inbox":
        return this.inbox(userId);
      case "/pause": {
        const result = await this.controls.setKillSwitch(userId, true);
        return this.tell(`Kill switch on: nothing runs or acts.${result.stoppedRuns ? ` ${result.stoppedRuns} run(s) stopped.` : ""}`);
      }
      case "/resume":
        await this.controls.setKillSwitch(userId, false);
        return this.tell("Kill switch off: pipelines run again (stopped runs stay stopped).");
      default: {
        // M49: a pipeline's command, with what follows it and the photo or file it came with.
        const pipeline = command.length > 1 ? await this.commands.find(userId, command.slice(1)) : undefined;
        // M80: an App on a bot of its own answers there only.
        const elsewhere = pipeline && (await this.commands.appBots(userId)).find((b) => b.appIds.includes(pipeline.appId));
        if (elsewhere) return this.tell(`${command} is on ${elsewhere.name}: send it there.`);
        if (pipeline)
          return this.byCommand(userId, pipeline, { command: command.slice(1), text: text.slice(word.length).trim(), file, message }, (m) => this.say(m));
        return this.tell(await this.help(userId));
      }
    }
  }

  /** M49: a command's pipeline started with {{trigger.text}} and {{trigger.file}}. */
  private async byCommand(
    userId: string,
    pipeline: PipelineCommand,
    sent: { command: string; text: string; file: TelegramFile | null; message: NonNullable<Update["message"]> },
    say: (message: string | TelegramMessage) => Promise<number>,
  ): Promise<void> {
    try {
      const run = await this.runs.startVersion(userId, pipeline.pipelineVersionId, false, "telegram", {
        command: sent.command,
        text: sent.text,
        file: sent.file,
        messageId: sent.message.message_id,
        sentAt: new Date(sent.message.date * 1000).toISOString(),
      });
      await say({ text: `On it: ${pipeline.name}.`, buttons: this.open(`/runs/${run.runId}`, "Open the run") });
    } catch (error) {
      await say(`${pipeline.name} didn't start: ${reasonOf(error)}`);
    }
  }

  /** Storm's own commands, then the pipelines' on this bot; M80: then each App bot's, by name. */
  private async help(userId: string): Promise<string> {
    const [registry, bots] = await Promise.all([this.commands.registry(userId), this.commands.appBots(userId)]);
    const onBot = (appId: string) => bots.some((b) => b.appIds.includes(appId));
    const mine = registry.filter((c) => !onBot(c.appId)).map((c) => `/${c.command}: ${c.description}`);
    const elsewhere = bots.flatMap((b) => {
      const theirs = registry.filter((c) => b.appIds.includes(c.appId)).map((c) => `/${c.command}`);
      return theirs.length ? [`On ${b.name}: ${theirs.join(", ")}`] : [];
    });
    return [...HELP, ...mine, BUILDER_HELP, ...elsewhere].join("\n");
  }

  /** A reply to a question's message: the answer (kept as a fact, the run goes on). False: it replies to something else. */
  private async answer(messageId: number, text: string): Promise<boolean> {
    const userId = await this.userId();
    const question = await this.facts.questionForTelegram(userId, messageId);
    if (!question) return false;
    try {
      const answered = await this.facts.answer(userId, question.questionId, text);
      await this.tell(`Thanks: "${answered.question}" is ${answered.answer}. Kept for the next forms; the run goes on.`);
    } catch (error) {
      await this.tell(`Not taken: ${error instanceof Error ? error.message : String(error)}`);
    }
    return true;
  }

  /**
   * A message for the builder (M21): answered in the background, since a turn can take longer than Telegram waits
   * for this webhook (it would send the update again). "typing…" until then.
   */
  private talk(userId: string, text: string): void {
    const typing = () => void sendTelegramTyping(this.notices.config, this.notices.send).catch(() => undefined);
    typing();
    const timer = setInterval(typing, TYPING_EVERY_MS);
    const turn = this.builder
      .talk(userId, text)
      .then((answer) => this.tell(answer))
      .catch((error: unknown) => this.tell(`The builder didn't answer: ${reasonOf(error)}`))
      .catch((error: unknown) => this.logger.warn(`Builder answer not sent: ${reasonOf(error)}`))
      .finally(() => {
        clearInterval(timer);
        this.working.delete(turn);
      });
    this.working.add(turn);
  }

  private async editPipeline(userId: string, name: string): Promise<void> {
    const pipeline = await this.pipelineNamed(userId, name, "/edit");
    if (!pipeline) return;
    const chat = await this.builder.edit(userId, pipeline.pipelineId);
    await this.tell(`Talking about ${pipeline.name}${chat.currentVersion ? ` v${chat.currentVersion}` : ""}: what should change?`);
  }

  /** One of the user's saved pipelines by its name or the start of it; otherwise says which there are, and null. */
  private async pipelineNamed(userId: string, name: string, command: string): Promise<{ pipelineId: string; name: string } | null> {
    const pipelines = await pipelineResources.list(
      this.prisma.client,
      { userId },
      {
        where: { currentVersionId: { not: null } },
        orderBy: { name: "asc" },
        include: { app: { select: { name: true } } },
      },
    );
    // M74-T2d: each as people see it, with its App's title ("Tables · Growth").
    const listed = () => pipelines.map((p) => shownPipeline(p)).join(", ") || "none yet";
    const wanted = name.trim().toLowerCase();
    if (!wanted) {
      await this.tell(`${command} <pipeline>. Pipelines: ${listed()}`);
      return null;
    }
    const exact = pipelines.filter((p) => p.name.toLowerCase() === wanted || shownPipeline(p).toLowerCase() === wanted);
    // M74-T2c2: or by its acronym, or as `app/pipeline`, as a text names it.
    const apps = new Map(
      (await appResources.list(this.prisma.client, { userId }, { select: { appId: true, acronym: true } })).map((a) => [
        a.appId,
        a.acronym,
      ]),
    );
    const byAcronym = pipelines.filter((p) => p.acronym === wanted || `${apps.get(p.appId)}/${p.acronym}` === wanted);
    const named = exact.length ? exact : byAcronym;
    const found = named.length ? named : pipelines.filter((p) => p.name.toLowerCase().startsWith(wanted));
    if (found.length !== 1) {
      const which = found.length ? `"${name}" could be: ${found.map((p) => shownPipeline(p)).join(", ")}` : `No pipeline "${name}"`;
      await this.tell(`${which}. Pipelines: ${listed()}`);
      return null;
    }
    return { pipelineId: found[0].pipelineId, name: shownPipeline(found[0]) };
  }

  private async run(userId: string, name: string): Promise<void> {
    const pipeline = await this.pipelineNamed(userId, name, "/run");
    if (!pipeline) return;
    try {
      const run = await this.runs.start(userId, pipeline.pipelineId, false, "telegram");
      await this.say({ text: `Started ${pipeline.name}.`, buttons: this.open(`/runs/${run.runId}`, "Open the run") });
    } catch (error) {
      await this.say(`${pipeline.name} didn't start: ${reasonOf(error)}`);
    }
  }

  private async status(userId: string): Promise<void> {
    const [paused, running, waiting, proposals, recent] = await Promise.all([
      this.controls.isPaused(userId),
      this.prisma.client.run.count({ where: { userId, status: { in: ["QUEUED", "RUNNING"] } } }),
      this.prisma.client.run.count({ where: { userId, status: "WAITING_FOR_USER" } }),
      this.prisma.client.proposal.count({ where: { userId, status: "PENDING_REVIEW", run: { dryRun: false } } }),
      this.prisma.client.run.findMany({
        where: { userId },
        orderBy: { startedAt: "desc" },
        take: 5,
        include: { pipelineVersion: { select: { pipeline: { select: PIPELINE_SHOWN } } } },
      }),
    ]);
    const lines = [
      `Kill switch: ${paused ? "ON" : "off"}`,
      `Running or queued: ${running} · waiting for you: ${waiting} · proposals: ${proposals}`,
      ...(recent.length ? ["", "Last runs:"] : []),
      ...recent.map(
        (r) =>
          `• ${shownPipeline(r.pipelineVersion.pipeline)}: ${r.status} (${r.trigger}, ${r.startedAt.toISOString().slice(0, 16).replace("T", " ")} UTC)`,
      ),
    ];
    await this.say({ text: lines.join("\n"), buttons: this.open("/", "Open Storm") });
  }

  private async inbox(userId: string): Promise<void> {
    const pending = await this.prisma.client.proposal.findMany({
      where: { userId, status: "PENDING_REVIEW", run: { dryRun: false } },
      include: TELEGRAM_PROPOSAL_INCLUDE,
      orderBy: [{ dateCreated: "asc" }, { itemIndex: "asc" }],
    });
    if (pending.length === 0) return this.tell("Nothing waits for you.");
    if (pending.length > ONE_BY_ONE) {
      const lines = pending.slice(0, 20).map((p) => {
        const shown = forTelegram(p);
        return `• ${shown.pipeline}: ${shown.gate === "gate.review" ? "pick items" : shown.stepType} → ${shown.target}`;
      });
      const more = pending.length > 20 ? `\n… and ${pending.length - 20} more` : "";
      return this.tell({
        text: `${pending.length} proposals wait:\n${lines.join("\n")}${more}`,
        buttons: this.open("/inbox", "Open the inbox"),
      });
    }
    const approvals = await this.approvalsOn(userId);
    const senders = await telegramSenders(this.prisma.client, pending);
    for (const proposal of pending) {
      const messageId = await this.say(proposalMessage(forTelegram(proposal, senders), { approvals, appOrigin: this.env.APP_ORIGIN }));
      // The newest message about it is the one kept in line with its decision.
      await this.prisma.client.proposal.update({
        where: { proposalId: proposal.proposalId },
        data: { telegramMessageId: messageId, notifiedAt: new Date() },
      });
    }
  }

  private async button(query: NonNullable<Update["callback_query"]>): Promise<void> {
    if (!this.mine(query.from, query.message?.chat)) return;
    const answer = (text: string) => answerTelegramCallback(this.notices.config, query.id, text, this.notices.send);
    const built = parseBuilderCallback(query.data ?? "");
    if (built) {
      try {
        const result = await this.builder.press(await this.userId(), built);
        if (result.message) await this.tell(result.message);
        return answer(result.answer);
      } catch (error) {
        return answer(reasonOf(error).slice(0, 190));
      }
    }
    // M53-T3: Approve all, a step's batch at once, only as it was when told.
    const batch = parseBatchCallback(query.data ?? "");
    if (batch) {
      try {
        return answer(await this.approveBatch(await this.userId(), batch.runId, batch.hash));
      } catch (error) {
        return answer(reasonOf(error).slice(0, 190));
      }
    }
    const callback = parseProposalCallback(query.data ?? "");
    if (!callback) return answer("Unknown button");
    const userId = await this.userId();
    const proposal = await this.prisma.client.proposal.findFirst({
      where: { proposalId: callback.proposalId, userId },
      include: TELEGRAM_PROPOSAL_INCLUDE,
    });
    if (!proposal) return answer("That proposal is gone");
    const shown = forTelegram(proposal, await telegramSenders(this.prisma.client, [proposal]));
    if (proposal.status !== "PENDING_REVIEW") {
      if (query.message)
        await this.edit(query.message.message_id, decidedMessage(shown, `Already ${proposal.status.toLowerCase().replace("_", " ")}`));
      return answer(`Already ${proposal.status.toLowerCase().replace("_", " ")}`);
    }
    if (!(await this.approvalsOn(userId))) return answer("Approvals on Telegram are off (Settings): open it in Storm");
    if (shown.gate !== "gate.act") return answer("Pick the items in Storm");

    try {
      if (callback.action === "reject") {
        await this.proposals.reject(userId, proposal.proposalId, "Rejected on Telegram", "Telegram");
        return answer("Rejected");
      }
      const full =
        proposalMessage(shown, { approvals: true })
          .buttons?.flat()
          .some((b) => b.text === "Approve") ?? false;
      if (!full) return answer("Too long to approve here: open it in Storm");
      if (!hashMatches(shown.payloadHash, callback.hash)) return answer("It changed since this message: open it in Storm");
      const fresh = ((proposal.targets as TargetView[] | null) ?? []).filter((t) => t.isNew);
      if (fresh.length) return answer(`New target ${fresh.map((t) => t.value).join(", ")}: approve it in Storm`);
      await this.proposals.approve(userId, proposal.proposalId, { approveNewTargets: [] }, "Telegram");
      return answer("Approved: it acts now");
    } catch (error) {
      return answer(reasonOf(error).slice(0, 190));
    }
  }

  /** M53-T3: the run's act step whose pending proposals are the batch told (same ids), approved as they are. */
  private async approveBatch(userId: string, runId: string, hash: string): Promise<string> {
    if (!(await this.approvalsOn(userId))) return "Approvals on Telegram are off (Settings): open the inbox";
    const pending = await this.prisma.client.proposal.findMany({
      where: { userId, runId, status: "PENDING_REVIEW" },
      include: { step: { select: { type: true } } },
    });
    const byStep = new Map<string, typeof pending>();
    for (const p of pending) if (p.step.type === "gate.act") byStep.set(p.stepKey, [...(byStep.get(p.stepKey) ?? []), p]);
    const batch = [...byStep.values()].find((group) => batchHash(group.map((p) => p.proposalId)) === hash);
    if (!batch) return "It changed since this message: open the inbox";
    const fresh = [...new Set(batch.flatMap((p) => ((p.targets as TargetView[] | null) ?? []).filter((t) => t.isNew).map((t) => t.value)))];
    if (fresh.length) return `New target ${fresh.join(", ")}: approve it in Storm`;
    await this.proposals.decideBatch(userId, { approve: batch.map((p) => p.proposalId), reject: [], approveNewTargets: [] }, "Telegram");
    return `Approved ${batch.length}: they act now`;
  }

  private async approvalsOn(userId: string): Promise<boolean> {
    return (await this.prisma.client.userSetting.findUnique({ where: { userId } }))?.telegramApprovals ?? true;
  }

  private async userId(): Promise<string> {
    return (await this.prisma.client.user.findUniqueOrThrow({ where: { email: this.env.APP_ADMIN_EMAIL } })).userId;
  }

  private open(path: string, text: string): TelegramMessage["buttons"] {
    return this.env.APP_ORIGIN ? [[{ text, url: `${this.env.APP_ORIGIN}${path}` }]] : [];
  }

  private async tell(message: string | TelegramMessage): Promise<void> {
    await this.say(message);
  }

  private say(message: string | TelegramMessage): Promise<number> {
    return sendTelegramMessage(this.notices.config, typeof message === "string" ? { text: message } : message, this.notices.send);
  }

  private async edit(messageId: number, message: TelegramMessage): Promise<void> {
    await editTelegramMessage(this.notices.config, messageId, message, this.notices.send).catch(() => undefined);
  }
}

/** M49: a photo or a file as a telegram.command brings it ({{trigger.file}}); file.keep downloads it. */
interface TelegramFile {
  telegramFileId: string;
  name: string;
  mime: string;
  size: number;
  /** M80: the App bot it was sent to (its file opens only with that bot's token); left out, the Storm bot. */
  botId?: string;
}

/** From the user, in their private chat with the bot (its id is their user id). */
function isMine(owner: number, from: { id: number } | undefined, chat: { id: number; type: string } | undefined): boolean {
  return from?.id === owner && chat?.type === "private" && chat.id === owner;
}

/** M80: what an App bot takes: its commands, its default, and that the rest is on the Storm bot. */
function appBotHelp(bot: TelegramAppBot, commands: readonly PipelineCommand[], unknown: string | null): string {
  const fallback = commands.find((c) => c.pipelineId === bot.defaultPipelineId);
  return [
    ...(unknown ? [`/${unknown} isn't on ${bot.name}.`] : []),
    `${bot.name}:`,
    ...commands.map((c) => `/${c.command}: ${c.description}`),
    ...(commands.length === 0 ? ["No commands on yet: switch on a pipeline with a Telegram command in its App."] : []),
    ...(fallback ? [`A message or a file without a command: /${fallback.command}.`] : []),
    "Storm's own commands, the builder and approvals are on the Storm bot.",
  ].join("\n");
}

function fileOf(message: NonNullable<Update["message"]>): TelegramFile | null {
  const photo = message.photo?.at(-1);
  if (photo) return { telegramFileId: photo.file_id, name: `photo-${message.date}.jpg`, mime: "image/jpeg", size: photo.file_size ?? 0 };
  const document = message.document;
  if (document) {
    return {
      telegramFileId: document.file_id,
      name: document.file_name ?? `file-${message.date}`,
      mime: document.mime_type ?? "application/octet-stream",
      size: document.file_size ?? 0,
    };
  }
  return null;
}

function reasonOf(error: unknown): string {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === "string") return response;
    const text = (response as { message?: unknown }).message;
    return typeof text === "string" ? text : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
