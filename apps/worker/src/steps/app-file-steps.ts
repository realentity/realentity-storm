import { appFiles, apps, type AppFileRow, type Prisma, type PrismaClient } from "@realentity/storm-db";
import { FileProblem, readStored, recordFile, removeFromDisk, storeFile, sweepFiles, detectFile, safeName, type EntityFile } from "@realentity/storm-files";
import { downloadTelegramFile, FILE_KINDS, fileRefId, telegramReady, type TelegramConfig, type TelegramSource } from "@realentity/storm-shared";
import { type EmailMessage } from "@realentity/storm-steps";
import { type ArtifactStore } from "../browser/artifact-store";
import { mailWho, type MailConnector } from "../mail/mail-connector";
import { settingOf, type Setting } from "../runner/setting";
import { type StepContext, type StepExecutor } from "../runner/step-executor";
import { appType, changingData } from "./entity-steps";

/** The download limit's default (Settings → Runs & browser). */
const DEFAULT_MAX_MB = 25;
/** An email's attachments are read from a message at most this large. */
const MAX_MESSAGE_BYTES = 30 * 1_048_576;

/**
 * M46: an App's entity files as the worker sees them: read (file.read, llm.extract) only when they are the pipeline's own
 * App's; kept (file.keep) under DOCUMENTS_DIR/app-files, for data.save to attach.
 */
export class AppFileStore {
  constructor(readonly root: string) {}

  /** An entity's file of the pipeline's App: its row and content. Anything else (another App's, a made-up id) isn't found. */
  async read(prisma: PrismaClient, context: StepContext, value: unknown): Promise<{ row: AppFileRow; content: Buffer }> {
    const id = fileRefId(value);
    if (!id) throw new Error("Not a stored file: give a data item's file field, e.g. {{item.scan}}");
    const appId = await appOf(prisma, context);
    const row = await appFiles.tryGetAttached(prisma, { userId: context.userId }, id, appId);
    if (!row) throw new Error(`No file ${id} in this pipeline's App`);
    return { row, content: await readStored(this.root, row.path) };
  }
}

/** The pipeline's App's id: by the id its version was saved with, else by its acronym (M39-T3, M74-T2c1). */
async function appOf(prisma: PrismaClient, context: StepContext): Promise<string> {
  if (!context.app) throw new Error("Files are an App's: this pipeline has no app:");
  const owner = { userId: context.userId };
  const app = await apps.tryGet(
    prisma,
    owner,
    context.appId ? { kind: "app", id: context.appId } : { kind: "app", acronym: context.app, scope: owner },
  );
  if (!app) throw new Error(`There is no App "${context.app}"`);
  return app.appId;
}

/** A file field a pipeline may write, as its App is now: the App, and what the field takes. */
async function fileField(
  prisma: Prisma.TransactionClient,
  context: StepContext,
  typeName: string,
  fieldName: string,
): Promise<{ appId: string; kind: "file" | "image"; place: { typeId: string; fieldId: string } }> {
  const { appId, type, ids } = await appType(prisma, context, typeName);
  const field = type.fields[fieldName];
  if (!field || !FILE_KINDS.includes(field.type)) throw new Error(`${typeName}.${fieldName} isn't a file or an image`);
  if (field.mine) throw new Error(`${typeName}.${fieldName} is mine: a pipeline can't write it`);
  return { appId, kind: field.type as "file" | "image", place: ids.field(typeName, fieldName) };
}

interface KeepInput {
  type: string;
  field: string;
  message?: EmailMessage;
  mailbox: string;
  artifact?: string;
  telegram?: { telegramFileId: string; name: string; mime: string; size: number; botId?: string } | null;
  max: number;
}

/**
 * file.keep (M46-T4): an email's attachments, or a file browser.download kept, stored as files of a type's file or
 * image field (checked by content: an image field takes only images). Their references go into data.save's items,
 * which attaches them to the entity; kept files no entity took go after a day. Nothing leaves Storm. A dry run stores
 * nothing and says how many it would keep.
 */
export class FileKeepStep implements StepExecutor {
  readonly type = "file.keep";

  constructor(
    private readonly prisma: PrismaClient,
    private readonly files: AppFileStore,
    private readonly mail: MailConnector,
    private readonly artifacts?: ArtifactStore,
    private readonly limitMb: Setting<number> = DEFAULT_MAX_MB,
    /**
     * M49: the bot, to download a file sent with a command; tests give a stand-in fetch. M80: `bot`, an App bot by its
     * id, for a file sent to one.
     */
    private readonly telegram?: { config: TelegramSource; bot?: (botId: string, userId: string) => Promise<TelegramConfig>; fetch?: typeof fetch },
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { type: typeName, field: fieldName, message, mailbox, artifact, telegram, max } = input as unknown as KeepInput;
    const sources = [message, artifact, telegram].filter((s) => s !== undefined);
    if (sources.length !== 1)
      throw new Error("file.keep keeps the files of one email (message), one download (artifact) or one Telegram message (telegram)");
    const { appId, kind } = await fileField(this.prisma, context, typeName, fieldName);
    const maxMb = await settingOf(this.limitMb, context.userId);

    const candidates: { name: string; content: Buffer }[] = [];
    if (message) {
      if (message.attachments.length > 0) {
        const attachments = await this.mail.attachments(mailWho(context, message.account), {
          mailbox,
          uid: message.uid,
          maxBytes: MAX_MESSAGE_BYTES,
        });
        candidates.push(...attachments.map((a) => ({ name: a.filename ?? "attachment", content: a.content })));
      }
    } else if (telegram !== undefined) {
      // A command sent without a photo or file: nothing to keep.
      if (telegram !== null) {
        const bot = this.telegram && telegram.botId ? this.telegram.bot : undefined;
        const config: TelegramSource | undefined = bot ? () => bot(telegram.botId!, context.userId) : this.telegram?.config;
        if (!this.telegram || !config || !(await telegramReady(config)))
          throw new Error(telegram.botId ? "The bot it was sent to is off or gone (Settings → Telegram → Bots)" : "The Storm bot isn't set up (Settings → Telegram)");
        const content = await downloadTelegramFile(
          config,
          telegram.telegramFileId,
          Math.min(maxMb * 1_048_576, 20 * 1_048_576),
          this.telegram.fetch,
        );
        candidates.push({ name: telegram.name, content });
      }
    } else {
      if (!this.artifacts) throw new Error("Downloads aren't available here");
      const read = await this.artifacts.readDownload(this.prisma, context.userId, artifact!);
      candidates.push({ name: read.name, content: read.content });
    }

    const kept: EntityFile[] = [];
    const skipped: { name: string; reason: string }[] = [];
    let found = 0;
    for (const candidate of candidates) {
      const name = safeName(candidate.name);
      if (found >= max) {
        skipped.push({ name, reason: `more than ${max}` });
        continue;
      }
      if (candidate.content.length > maxMb * 1_048_576) {
        skipped.push({ name, reason: `larger than ${maxMb} MB` });
        continue;
      }
      const detected = detectFile(candidate.content, name, kind);
      if ("problem" in detected) {
        skipped.push({ name, reason: detected.problem });
        continue;
      }
      found++;
      if (context.dryRun) continue;
      try {
        const stored = await storeFile(this.files.root, candidate.content, name, kind);
        // The App as it is now: saved since this began, the field may be gone or take something else (M72-T7).
        const recorded = changingData(this.prisma, appId, context, async (tx) => {
          const now = await fileField(tx, context, typeName, fieldName);
          if (now.appId !== appId || now.kind !== kind) throw new Error(`${typeName}.${fieldName} changed while its files were kept: run it again`);
          return recordFile(tx, { userId: context.userId }, now.place, stored);
        });
        kept.push(
          await recorded.catch(async (error: unknown) => {
            await removeFromDisk(this.files.root, [stored]);
            throw error;
          }),
        );
      } catch (error) {
        if (!(error instanceof FileProblem)) throw error;
        found--;
        skipped.push({ name, reason: error.message });
      }
    }
    if (!context.dryRun) await sweepFiles(this.prisma, { userId: context.userId }, this.files.root, appId);
    return { files: kept, first: kept[0] ?? null, found, skipped };
  }
}
