import { createHash } from "node:crypto";
import { emailAccounts, type PrismaClient } from "@realentity/storm-db";
import { embeddingsSource, type Embeddings, type EmbeddingsSource, type LlmClient, type ModelRouter } from "@realentity/storm-llm";
import { type FileRef } from "@realentity/storm-shared";
import { isNoReplyAddress, unanswerable, type EmailMessage } from "@realentity/storm-steps";
import { z } from "zod";
import { mailWho, NoEmailAccountError, TOPICS_ACCOUNT, type MailConnector, type OutgoingAttachment } from "../mail/mail-connector";
import { type AppFileStore } from "./app-file-steps";
import { topicMailboxes } from "../sources/topic-mailboxes";
import { type StepContext, type StepExecutor } from "../runner/step-executor";
import { type StepLearning } from "../learning/learning";
import { emailBlock } from "./email-block";
import { readThread, THREAD_RULE } from "./email-thread";
import { EmailAttachmentsStep } from "./attachment-steps";
import { EmailAwaitingStep } from "./follow-up-steps";
import { DATA_ONLY, EXAMPLES_RULE, LlmStep } from "./llm-steps";
import { drewOn, MEMORY_RULE, topicMemory, UsedFacts } from "./topic-context";

export { emailBlock };

const DAY_MS = 24 * 60 * 60 * 1000;
/** Per email in a classification prompt: the opening is enough to triage. */
const TRIAGE_TEXT = 3_000;

/**
 * email.fetch: new messages since this pipeline's last read (MailCursor, one per account), oldest first. A dry run reads
 * but doesn't move the cursor, so the real run still sees the same messages. `account: topics` (M50-T16) reads every
 * mailbox the user's topics read; each message says which it came from.
 */
export class EmailFetchStep implements StepExecutor {
  readonly type = "email.fetch";

  constructor(
    private readonly mail: MailConnector,
    private readonly prisma: PrismaClient,
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { mailbox, limit, sinceDays, account } = input as { mailbox: string; limit: number; sinceDays: number; account?: string };
    const since = new Date(Date.now() - sinceDays * DAY_MS);
    const accounts =
      account === TOPICS_ACCOUNT ? (await topicMailboxes(this.prisma, context.userId)).accounts : [await this.accountOf(context, account)];
    if (accounts.length === 0) throw new NoEmailAccountError();
    const messages: EmailMessage[] = [];
    for (const emailAccountId of accounts) messages.push(...(await this.read(context, emailAccountId, mailbox, limit, since)));
    // Oldest first across the mailboxes too.
    return { messages: accounts.length > 1 ? messages.sort((a, b) => a.date.localeCompare(b.date)) : messages };
  }

  /** The account a step reads: its slot's, an id from data, else the default one. */
  private async accountOf(context: StepContext, account: string | undefined): Promise<string> {
    const who = mailWho(context, account);
    if (who.account) return who.account;
    const fallback = await emailAccounts.tryDefault(this.prisma, { userId: context.userId }, { select: { emailAccountId: true } });
    if (!fallback) throw new NoEmailAccountError();
    return fallback.emailAccountId;
  }

  private async read(context: StepContext, emailAccountId: string, mailbox: string, limit: number, since: Date): Promise<EmailMessage[]> {
    // Its cursor, or one kept from before cursors had an account (it continues for the account it then read).
    const cursor = await this.prisma.mailCursor.findFirst({
      where: { pipelineId: context.pipelineId, mailbox, OR: [{ emailAccountId }, { emailAccountId: null }] },
      orderBy: { emailAccountId: { sort: "asc", nulls: "last" } },
    });
    const result = await this.mail.fetch(
      { userId: context.userId, account: emailAccountId },
      { mailbox, after: cursor ? { uidValidity: cursor.uidValidity, lastUid: Number(cursor.lastUid) } : null, since, limit },
    );
    if (!context.dryRun) {
      const position = { uidValidity: result.position.uidValidity, lastUid: BigInt(result.position.lastUid), emailAccountId };
      if (cursor) await this.prisma.mailCursor.update({ where: { mailCursorId: cursor.mailCursorId }, data: position });
      else await this.prisma.mailCursor.create({ data: { userId: context.userId, pipelineId: context.pipelineId, mailbox, ...position } });
    }
    return result.messages;
  }
}

/** email.classify: one label per email (Haiku by default); emails with a `keep` label go to `kept`. */
export class EmailClassifyStep extends LlmStep {
  readonly type = "email.classify";

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { messages, instruction, labels, keep, answerable } = input as {
      messages: EmailMessage[];
      instruction: string;
      labels: string[];
      keep: string[];
      answerable?: boolean;
    };
    // An email the user can't answer (a no-reply sender, theirs to themselves) is never kept for a reply: dropped without the LLM.
    const answerableOnly = answerable ?? keep.includes("reply");
    const all = messages.map((message, index) => ({ index, message, why: answerableOnly ? unanswerable(message) : null }));
    const asked = all.filter((m) => m.why === null);
    const notKept = labels.find((l) => !keep.includes(l)) ?? "skip";
    const schema = z.object({
      results: z.array(z.object({ index: z.number().int(), label: z.enum(labels as [string, ...string[]]), reason: z.string() })),
    });
    // The instruction and the labels are the same for every chunk: they live in the (cached) system prompt.
    const system =
      "You triage emails for the user's personal automation pipeline. Give every email exactly one of the allowed labels and a " +
      `one-sentence reason, using the email's index. ${DATA_ONLY}\n` +
      `<instruction>${instruction}</instruction>\n<labels>${labels.join(", ")}</labels>`;
    const answered = asked.length
      ? await this.perItem(
          asked.map(({ message }, index) => ({ index, ...message })),
          (chunk) => this.call(context, system, chunk, schema, true),
          (index) => emailBlock(asked[index].message, TRIAGE_TEXT, index),
        )
      : [];
    const results = [
      ...answered.map((r) => ({ ...r, index: asked[r.index].index })),
      ...all.filter((m) => m.why !== null).map((m) => ({ index: m.index, label: notKept, reason: `Can't be answered: ${m.why}` })),
    ].sort((a, b) => a.index - b.index);
    // email.classified (M12-T1): one event per labelled email, for the pipelines that act on a label.
    for (const r of results) {
      const message = messages[r.index];
      if (message) await context.emit?.("email.classified", { label: r.label, reason: r.reason, message });
    }
    return {
      kept: results.filter((r) => keep.includes(r.label)).map((r) => messages[r.index]),
      dropped: results.filter((r) => !keep.includes(r.label)).map((r) => messages[r.index]),
      results,
    };
  }
}

/**
 * email.draftReply: a reply to one email (Sonnet by default), with the thread's earlier messages read from the mailbox
 * (M41-T1). Only a body: the subject is the original's with "Re:", and the recipient is never the LLM's to choose (it
 * comes from the fetched email at email.send). A follow-up too, a nudge on the user's own email that got
 * no answer (email.awaiting's), which its instruction asks for: email.draftFollowUp was this step with another one.
 */
export class DraftReplyStep extends LlmStep {
  readonly type = "email.draftReply";

  constructor(
    llm: LlmClient,
    router: ModelRouter,
    learning?: StepLearning,
    private readonly mail?: MailConnector,
    private readonly prisma?: PrismaClient,
    private readonly embeddings?: Embeddings | EmbeddingsSource | null,
  ) {
    super(llm, router, learning);
  }

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const {
      message,
      instruction,
      context: background,
      signature,
      topic = "auto",
    } = input as {
      message: EmailMessage;
      instruction: string;
      context?: unknown;
      signature?: string;
      topic?: string;
    };
    const memory = await topicMemory(this.prisma, context, message, topic, {
      embeddings: (await embeddingsSource(this.embeddings)?.current(context.userId)) ?? null,
      recordUsage: (usage) => context.recordUsage(usage),
    });
    const system = [
      "You draft emails for the user in a thread, to be reviewed and sent by them: a reply to <email>, the latest " +
        "message, or, when the instruction asks for a follow-up, a nudge on <email>, the user's own email that got no " +
        "answer, in the same thread to its recipient. Rules:",
      "- Write in the language <email> is written in.",
      "- Use only facts from <email>, its thread, <memory>, the instruction and the user's background. Never invent dates, prices, rates, " +
        "availability, names, links or commitments; where one is needed and unknown, write a placeholder like [date] " +
        "for the user to fill in.",
      "- Never accept, confirm or propose a date, time, rate or term on the user's behalf (not even one the sender " +
        "offered): leave it to the user with a placeholder like [my available times] or [my rate].",
      "- Don't state anything about the user (their experience, skills, situation, what they have read or done) beyond " +
        "their background, and don't promise follow-ups with a deadline.",
      "- A follow-up is short: a greeting, two or three sentences, a sign-off. It refers to <email> without repeating " +
        'it, politely and without pressure: no guilt, no deadline, no "just checking in" filler twice.',
      "- Plain text, no subject line, no quoted original. Start with the greeting.",
      signature ? "- End with the user's signature exactly as given." : "- End with a short sign-off, without a name.",
      `- ${THREAD_RULE}`,
      ...(memory.block ? [`- ${MEMORY_RULE}`] : []),
      `- ${EXAMPLES_RULE}`,
      DATA_ONLY,
      `<instruction>${instruction}</instruction>`,
      ...(background === undefined
        ? []
        : [`<context>\n${typeof background === "string" ? background : JSON.stringify(background, null, 2)}\n</context>`]),
      ...(signature ? [`<signature>\n${signature}\n</signature>`] : []),
    ].join("\n");
    const schema = z.object({
      body: z.string().min(1),
      language: z.string().min(2).max(16).describe("ISO 639-1 code of the draft's language, e.g. en, bg"),
      ...(memory.block ? { used: UsedFacts } : {}),
    });
    const email = emailBlock(message);
    // Examples are found by the email alone: the thread is what was said, not what kind of reply it needs.
    const [examples, thread] = await Promise.all([
      this.examplesFor(context, email),
      readThread(this.mail, mailWho(context, message.account), message),
    ]);
    // The topic's memory changes less often than the email: a cached start of the prompt.
    const draft = await this.call(
      context,
      system,
      `${examples}${thread}${memory.passages}${email}`,
      schema,
      true,
      memory.block || undefined,
    );
    return {
      subject: replySubject(message.subject),
      body: draft.body.trim(),
      language: draft.language.toLowerCase(),
      drewOn: drewOn(memory, (draft as { used?: string[] }).used ?? []),
    };
  }
}

export function replySubject(subject: string): string {
  const trimmed = subject.trim();
  return /^(re|aw|отн)\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed || "(no subject)"}`;
}

/**
 * email.send: exactly the approved payload; a reply in the thread when `inReplyTo` is set. M59-T1: its attachments are
 * files of the pipeline's App, each the one approved (its name, type and size; its content as it was kept).
 */
export class EmailSendStep implements StepExecutor {
  readonly type = "email.send";

  constructor(
    private readonly mail: MailConnector,
    private readonly files?: { prisma: PrismaClient; store: AppFileStore },
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { to, subject, body, inReplyTo, references, attachments, account, listUnsubscribe } = input as {
      to: string;
      subject: string;
      body: string;
      inReplyTo?: string;
      references?: string[];
      attachments?: FileRef[];
      account?: string | null;
      listUnsubscribe?: string;
    };
    // Never a reply to an address nobody reads, whatever the pipeline says (the user's own address: the connector refuses).
    if (inReplyTo && isNoReplyAddress(to)) throw new Error(`Not sent: ${to} is a no-reply address, nobody reads replies to it`);
    // The thread is the original's references plus the message replied to (RFC 5322 §3.6.4).
    const thread = inReplyTo ? [...(references ?? []).filter((id) => id !== inReplyTo), inReplyTo] : references;
    const files = attachments?.length ? await this.attached(attachments, context) : undefined;
    return this.mail.send(mailWho(context, account), {
      to,
      subject,
      body,
      inReplyTo,
      references: thread,
      ...(files ? { attachments: files } : {}),
      ...(listUnsubscribe ? { listUnsubscribe } : {}),
    });
  }

  /** Each file as approved, read from the pipeline's App; one changed or gone since sends nothing. */
  private async attached(refs: FileRef[], context: StepContext): Promise<OutgoingAttachment[]> {
    if (!this.files) throw new Error("Not sent: an App's files aren't available here to attach");
    const files: OutgoingAttachment[] = [];
    for (const ref of refs) {
      const { row, content } = await this.files.store.read(this.files.prisma, context, ref);
      const sha256 = createHash("sha256").update(content).digest("hex");
      if (row.filename !== ref.name || row.size !== ref.size || row.mime !== ref.mime || sha256 !== row.sha256)
        throw new Error(`Not sent: the attachment ${ref.name} isn't the file approved (it changed since)`);
      files.push({ filename: row.filename, contentType: row.mime, content });
    }
    return files;
  }
}

export interface EmailStepDependencies {
  mail: MailConnector;
  prisma: PrismaClient;
  llm: LlmClient;
  router: ModelRouter;
  learning?: StepLearning;
  /** Drafts' passages closest to the email (M43-T4); without them, by its words. */
  embeddings?: Embeddings | EmbeddingsSource | null;
  /** M59-T1: an App's files, for email.send's attachments. */
  appFiles?: AppFileStore;
}

export function emailSteps(deps: EmailStepDependencies): StepExecutor[] {
  return [
    new EmailFetchStep(deps.mail, deps.prisma),
    new EmailClassifyStep(deps.llm, deps.router, deps.learning),
    new DraftReplyStep(deps.llm, deps.router, deps.learning, deps.mail, deps.prisma, deps.embeddings),
    new EmailAwaitingStep(deps.mail),
    new EmailAttachmentsStep(deps.mail),
    new EmailSendStep(deps.mail, deps.appFiles ? { prisma: deps.prisma, store: deps.appFiles } : undefined),
  ];
}
