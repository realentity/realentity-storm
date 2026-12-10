import { emptySlots, type BuilderPlan, type BuilderChatView, type BuilderMessageView, type CompiledDefinition, type ServerEnv, type TelegramMessage, TELEGRAM_MAX_TEXT, type Trigger } from "@realentity/storm-shared";
import { Inject, Injectable } from "@nestjs/common";
import { BuilderService } from "../builder/builder.service";
import { estimateText } from "../builder/estimate";
import { SERVER_ENV } from "../config/server-env";
import { PrismaService } from "../database/prisma.service";
import { BindingsService } from "../bindings/bindings.service";
import { PipelinesService } from "../pipelines/pipelines.service";

/** The Telegram chat goes on while the user is on it; after this long without a message, the next one starts a new chat. */
export const TELEGRAM_CHAT_IDLE_MS = 2 * 60 * 60 * 1000;

/** A builder button: save or dry-run a proposal (its message id), turn a pipeline on (its id). */
export type BuilderCallback = { action: "save" | "dryRun"; messageId: string } | { action: "turnOn"; pipelineId: string };

const CALLBACK = /^b([sdo]):([0-9a-f-]{36})$/;

export function parseBuilderCallback(data: string): BuilderCallback | null {
  const match = CALLBACK.exec(data);
  if (!match) return null;
  const [, kind, id] = match as unknown as [string, "s" | "d" | "o", string];
  return kind === "o" ? { action: "turnOn", pipelineId: id } : { action: kind === "s" ? "save" : "dryRun", messageId: id };
}

/**
 * The pipeline builder on the Storm bot (M21): a plain message is the user's next turn in the Telegram chat, the answer and
 * its proposal come back as a message with Save, Dry run and Open. Saving and dry runs go through BuilderService,
 * exactly as on the Builder page; a saved pipeline starts disabled until the user presses Turn on.
 */
@Injectable()
export class TelegramBuilder {
  constructor(
    private readonly prisma: PrismaService,
    private readonly builder: BuilderService,
    private readonly pipelines: PipelinesService,
    @Inject(SERVER_ENV) private readonly env: ServerEnv,
    private readonly bindings: BindingsService,
  ) {}

  /** A message to the builder: the answer as a Telegram message. Throws what the builder refused (busy, no key, cap). */
  async talk(userId: string, text: string, now = new Date()): Promise<TelegramMessage> {
    const chatId = await this.chatFor(userId, now);
    const chat = await this.builder.send(userId, chatId, { text });
    const answer = chat.messages.at(-1);
    if (!answer || answer.role !== "assistant") throw new Error("The builder gave no answer");
    return this.answer(chat, answer);
  }

  /** /new: the next message starts a new chat. */
  async forget(userId: string): Promise<void> {
    await this.prisma.client.userSetting.upsert({ where: { userId }, create: { userId }, update: { telegramBuilderChatId: null } });
  }

  /** /edit <pipeline>: a new chat about that pipeline. */
  async edit(userId: string, pipelineId: string): Promise<BuilderChatView> {
    const chat = await this.builder.create(userId, pipelineId);
    await this.remember(userId, chat.chatId);
    return chat;
  }

  async press(userId: string, callback: BuilderCallback): Promise<{ answer: string; message?: TelegramMessage }> {
    if (callback.action === "turnOn") {
      const pipeline = await this.pipelines.update(userId, callback.pipelineId, { enabled: true });
      return { answer: "Turned on", message: { text: `${pipeline.name} is on: it runs on its trigger.`, buttons: this.open(`/pipelines/${pipeline.pipelineId}`, "Open the pipeline") } };
    }
    const message = await this.prisma.client.builderMessage.findFirst({
      where: { builderMessageId: callback.messageId, chat: { userId } },
      select: { builderChatId: true },
    });
    if (!message) return { answer: "That proposal is gone" };
    if (callback.action === "dryRun") {
      const { chat, run } = await this.builder.dryRun(userId, message.builderChatId, callback.messageId);
      return {
        answer: "Dry run started",
        message: {
          text: `Dry run of ${chat.pipelineName ?? "the proposal"} started: nothing is sent, the gates only show what would be.`,
          buttons: this.open(`/runs/${run.runId}`, "Open the run"),
        },
      };
    }
    const chat = await this.builder.save(userId, message.builderChatId, callback.messageId);
    const pipeline = await this.pipelines.get(userId, chat.pipelineId!);
    const trigger = pipeline.current?.definition.trigger ?? "manual";
    // M50-T5: what it needs that isn't filled yet is chosen on its page (never named here); until then, no Turn on.
    const empty = emptySlots(await this.bindings.ofPipeline(userId, pipeline.pipelineId));
    const turnOn = !pipeline.enabled && trigger !== "manual" && empty.length === 0;
    const needs = empty.length
      ? ` It needs ${empty.map((s) => `"${s.need.label ?? s.slot}"`).join(", ")}: choose ${empty.length === 1 ? "it" : "them"} on its page.`
      : "";
    return {
      answer: "Saved",
      message: {
        text: `Saved: ${pipeline.name} v${pipeline.currentVersion}.${needs} ${
          turnOn ? `It is off: Turn on to run it ${triggerText(trigger)}.` : pipeline.enabled ? "It is on." : empty.length ? "" : "Start it with /run."
        }`.trim(),
        buttons: [
          ...(turnOn ? [[{ text: "Turn on", data: `bo:${pipeline.pipelineId}` }]] : []),
          ...(this.open(`/pipelines/${pipeline.pipelineId}`, "Open the pipeline") ?? []),
        ],
      },
    };
  }

  /** The Telegram chat if the user is still on it (and it isn't at its limit), else a new one. */
  private async chatFor(userId: string, now: Date): Promise<string> {
    const settings = await this.prisma.client.userSetting.findUnique({ where: { userId }, select: { telegramBuilderChatId: true } });
    const id = settings?.telegramBuilderChatId;
    const chat = id ? await this.prisma.client.builderChat.findFirst({ where: { builderChatId: id, userId } }) : null;
    if (chat && now.getTime() - chat.dateUpdated.getTime() < TELEGRAM_CHAT_IDLE_MS && !(await this.builder.atLimit(userId, chat))) {
      return chat.builderChatId;
    }
    const created = await this.builder.create(userId);
    await this.remember(userId, created.chatId);
    return created.chatId;
  }

  private async remember(userId: string, chatId: string): Promise<void> {
    await this.prisma.client.userSetting.upsert({
      where: { userId },
      create: { userId, telegramBuilderChatId: chatId },
      update: { telegramBuilderChatId: chatId },
    });
  }

  private answer(chat: BuilderChatView, message: BuilderMessageView): TelegramMessage {
    const parts: string[] = [];
    if (message.error) parts.push(`The builder failed: ${message.error}`);
    // M70-T2, M72-T3: the plan, which the Builder page shows as a card, said here in lines before the answer that asks about it.
    if (message.plan) parts.push(planText(message.plan.plan, message.plan.version));
    // M72-T5: what building what is left of it costs, about.
    if (message.plan && chat.plan?.estimate) parts.push(estimateText(chat.plan.estimate));
    if (message.text.trim()) parts.push(message.text.trim());
    if (message.compileErrors?.length) {
      parts.push(`Its last attempt didn't compile:\n${message.compileErrors.map((e) => `• ${e.path ? `${e.path}: ` : ""}${e.message}`).join("\n")}`);
    }
    const proposal = message.proposal;
    if (proposal) parts.push(proposalText(proposal.summary, proposal.definition, proposal.warnings.map((w) => w.message)));
    const footer = "\n\n(/new starts over)";
    let text = parts.join("\n\n") || "(no answer)";
    if (text.length + footer.length > TELEGRAM_MAX_TEXT) text = `${text.slice(0, TELEGRAM_MAX_TEXT - footer.length - 1)}…`;
    return {
      text: text + footer,
      buttons: [
        ...(proposal?.status === "open"
          ? [
              [
                { text: chat.pipelineId && chat.currentVersion ? `Save as v${chat.currentVersion + 1}` : "Save", data: `bs:${message.messageId}` },
                { text: "Dry run", data: `bd:${message.messageId}` },
              ],
            ]
          : []),
        ...(this.open(`/builder/${chat.chatId}`, "Open in Storm") ?? []),
      ],
    };
  }

  private open(path: string, text: string): TelegramMessage["buttons"] {
    return this.env.APP_ORIGIN ? [[{ text, url: `${this.env.APP_ORIGIN}${path}` }]] : undefined;
  }
}

/** A proposal in a few lines: what it does, when, its steps (gates marked), the compiler's warnings. */
export function proposalText(summary: string, definition: CompiledDefinition, warnings: string[]): string {
  const steps = definition.steps.map((step, i) => {
    const note = step.autoInserted ? " (added: waits for your approval)" : step.forEach ? " (for each item)" : "";
    return `${i + 1}. ${step.id}: ${step.type}${note}`;
  });
  return [
    `Proposal: ${summary}`,
    `${definition.title}, ${triggerText(definition.trigger)}`,
    ...steps,
    ...(warnings.length ? ["Warnings:", ...warnings.map((w) => `• ${w}`)] : []),
  ].join("\n");
}

/**
 * M70-T2, M72-T3: the plan in lines: the App with its types and pages, each pipeline, for a change what changes and what
 * stays, what I set up, what it can't do. A later version says it changed.
 */
export function planText(plan: BuilderPlan, version = 1): string {
  const lines = [`${version > 1 ? `The plan, changed (version ${version})` : "What I'll make"}: ${plan.summary}`];
  if (plan.app) {
    lines.push(`App: ${plan.app.title}`);
    for (const type of plan.app.types) lines.push(`• ${type.title}: ${type.about}${type.fields.length ? ` (${type.fields.join(", ")})` : ""}`);
    if (plan.app.pages.length) lines.push(`Pages: ${plan.app.pages.join("; ")}`);
  }
  for (const p of plan.pipelines) {
    const more = [p.waitsForMe && `waits for you: ${p.waitsForMe}`, p.sends && `sends: ${p.sends}`].filter(Boolean).join("; ");
    lines.push(`Pipeline ${p.title}, ${p.trigger}: ${p.does}${more ? ` (${more})` : ""}`);
  }
  if (plan.changes.length) lines.push(`Changes: ${plan.changes.join("; ")}`);
  if (plan.keeps.length) lines.push(`Stays as it is: ${plan.keeps.join("; ")}`);
  if (plan.setup.length) lines.push(`You set up: ${plan.setup.join("; ")}`);
  if (plan.cannot.length) lines.push(`Storm can't: ${plan.cannot.join("; ")}`);
  return lines.join("\n");
}

function triggerText(trigger: Trigger): string {
  if (trigger === "manual") return "started by hand";
  if ("schedule" in trigger) return `on the schedule ${trigger.schedule}${trigger.tz ? ` (${trigger.tz})` : ""}`;
  if ("on" in trigger) return `when ${String(trigger.on)} happens`;
  return "when its webhook is called";
}
