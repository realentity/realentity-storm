import { documents as documentResources, Integrations, type Document, type DocumentFile } from "@realentity/storm-db";
import { acronymProblem, type DocumentView, type ServerEnv } from "@realentity/storm-shared";
import { ID_NAME, sweepOrphans, type OrphanPlace } from "@realentity/storm-files";
import { BadRequestException, Inject, Injectable, Logger, NotFoundException, PayloadTooLargeException, type OnApplicationBootstrap } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, type ReadStream } from "node:fs";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { SERVER_ENV } from "../config/server-env";
import { PrismaService } from "../database/prisma.service";

/** What a form may attach, by content (magic bytes), not by the name or the browser's word. */
const TYPES: { mime: string; extensions: string[]; matches: (head: Buffer) => boolean }[] = [
  { mime: "application/pdf", extensions: [".pdf"], matches: (h) => h.subarray(0, 5).toString("latin1") === "%PDF-" },
  {
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    extensions: [".docx"],
    matches: (h) => h.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])),
  },
  { mime: "application/vnd.oasis.opendocument.text", extensions: [".odt"], matches: (h) => h.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) },
];

export interface UploadedFile {
  originalname: string;
  buffer: Buffer;
  size: number;
}

/** M74-T6b2: what an upload says besides its file: a new document's title, and its acronym (one of the user's: a new file for it). */
export interface UploadRequest {
  title: string;
  acronym: string;
}

/**
 * The user's documents (M10): their CV and the cover letters they attach to applications, under DOCUMENTS_DIR. The api writes
 * them; the worker only reads them and attaches one only as approved (by its file's id and SHA-256). M74-T6b2: a
 * document is its identity (acronym, title); uploading under its acronym gives it a new current file: the older row
 * and file stay, so a payload approved before still names the exact file it had.
 */
@Injectable()
export class DocumentsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(SERVER_ENV) private readonly env: ServerEnv,
    private readonly integrations: Integrations,
  ) {}

  /** M72-T7e: at start, the documents' files no row names go (only the api writes them; the worker can't). */
  async onApplicationBootstrap(): Promise<void> {
    try {
      const swept = await this.sweepOrphans();
      if (swept > 0) this.logger.log(`Deleted ${swept} document file(s) no row names`);
    } catch (error) {
      this.logger.warn(`Couldn't sweep the document files no row names: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * M72-T7e: the files at the top of DOCUMENTS_DIR that no document's row names (an upload whose save didn't happen: the
   * api stopped in between), once a day old. How many went.
   */
  sweepOrphans(now = new Date()): Promise<number> {
    const place: OrphanPlace = {
      dir: "",
      files: new RegExp(String.raw`^${ID_NAME}\.(${TYPES.flatMap((t) => t.extensions.map((e) => e.slice(1))).join("|")})$`),
      // Each user's rows, as theirs (the api reads as an owner): a file any of them names stays.
      known: async (paths) => {
        const named = new Set<string>();
        for (const { userId } of await this.prisma.client.user.findMany({ select: { userId: true } })) {
          for (const path of await documentResources.files.known(this.prisma.client, { userId }, paths)) named.add(path);
        }
        return named;
      },
    };
    return sweepOrphans(this.env.DOCUMENTS_DIR, place, now);
  }

  /** The user's documents that have a current file, by title. */
  async list(userId: string): Promise<DocumentView[]> {
    const rows = await documentResources.list(this.prisma.client, { userId });
    return rows.filter((row) => row.file).map((row) => documentView(row, row.file));
  }

  /**
   * M74-T6b2: a new file for the user's document of `acronym` (its title changed when given), or a new document: its
   * title, its acronym as asked or made from the title.
   */
  async upload(userId: string, request: UploadRequest, file: UploadedFile | undefined): Promise<DocumentView> {
    const problem = request.acronym ? acronymProblem(request.acronym) : null;
    if (problem) throw new BadRequestException(`"${request.acronym}" isn't an acronym: ${problem}`);
    const owner = { userId };
    const existing = request.acronym ? await documentResources.byAcronym(this.prisma.client, owner, request.acronym) : null;
    if (!existing && !request.title) throw new BadRequestException("A new document needs a title");
    if (request.title.length > 200) throw new BadRequestException("A title has at most 200 characters");
    if (!file || file.size === 0) throw new BadRequestException("No file, or an empty one");
    const { downloadMaxMb } = await this.integrations.runLimits(userId);
    if (file.size > downloadMaxMb * 1_048_576) throw new PayloadTooLargeException(`Larger than ${downloadMaxMb} MB`);
    const filename = safeName(file.originalname);
    const extension = extname(filename).toLowerCase();
    const type = TYPES.find((t) => t.extensions.includes(extension));
    if (!type) throw new BadRequestException("Only PDF, DOCX or ODT documents");
    if (!type.matches(file.buffer.subarray(0, 8))) throw new BadRequestException(`Its content isn't a ${extension} file`);

    const documentFileId = randomUUID();
    const path = `${documentFileId}${extension}`;
    const root = resolve(this.env.DOCUMENTS_DIR);
    await mkdir(root, { recursive: true });
    await writeFile(resolve(root, path), file.buffer, { mode: 0o640 });
    const sha256 = createHash("sha256").update(file.buffer).digest("hex");
    const data = { filename, mime: type.mime, size: file.size, sha256, path };
    // M72-T7e: a save that fails takes its file with it.
    const saved = this.prisma.client.$transaction(async (tx) => {
      let document: Document;
      if (!existing) {
        document = await documentResources.create(tx, owner, { title: request.title }, request.acronym || undefined);
      } else {
        document = request.title ? await documentResources.update(tx, owner, existing.documentId, { title: request.title }) : existing;
        await documentResources.files.replace(tx, owner, document.documentId);
      }
      const { files } = await documentResources.files.create(tx, owner, document.documentId, documentFileId, data);
      return documentView(document, files[0]);
    });
    return saved.catch(async (error: unknown) => {
      await rm(resolve(root, path), { force: true });
      throw error;
    });
  }

  /** M74-T6b2: its current file is no longer offered to forms; the document, its acronym and the files stay. */
  async remove(userId: string, acronym: string): Promise<void> {
    const document = await documentResources.byAcronym(this.prisma.client, { userId }, acronym);
    const updated = document ? await documentResources.files.replace(this.prisma.client, { userId }, document.documentId) : null;
    if (!updated?.count) throw new NotFoundException();
  }

  /** Any file of the user's documents: an approved payload may name one that was replaced since. */
  async file(userId: string, documentFileId: string): Promise<{ stream: ReadStream; mime: string; name: string; size: number }> {
    const file = await documentResources.files.tryGet(this.prisma.client, { userId }, documentFileId);
    if (!file) throw new NotFoundException();
    const root = resolve(this.env.DOCUMENTS_DIR);
    const path = resolve(root, file.path);
    const inside = relative(root, path);
    if (inside.startsWith("..") || isAbsolute(inside)) throw new NotFoundException();
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new NotFoundException("The file is gone");
    return { stream: createReadStream(path), mime: file.mime, name: file.filename, size: info.size };
  }
}

function documentView(document: Document, file: DocumentFile | null): DocumentView {
  return {
    documentId: document.documentId,
    acronym: document.acronym,
    title: document.title,
    file: file && {
      documentFileId: file.documentFileId,
      filename: file.filename,
      mime: file.mime,
      size: file.size,
      sha256: file.sha256,
      dateCreated: file.dateCreated.toISOString(),
    },
  };
}

/** The name a form will see: no path, no control characters, at most 120 characters. */
function safeName(name: string): string {
  const base = [...(name.split(/[/\\]/).pop() ?? "")]
    .filter((c) => c.charCodeAt(0) >= 0x20 && !'"<>|:*?'.includes(c))
    .join("")
    .trim();
  return (base || "document").slice(-120);
}
