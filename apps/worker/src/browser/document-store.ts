import { documents as documentResources, type PrismaClient } from "@realentity/storm-db";
import { type FormFile } from "@realentity/storm-steps";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { type StepContext } from "../runner/step-executor";

/** Who runs a step, and the documents its version holds by id (M74-T6b2). */
export type DocumentsNamed = Pick<StepContext, "userId" | "documentIds">;

/**
 * The user's documents (Documents page) for forms to attach, read-only here: the api stores them under DOCUMENTS_DIR. A
 * document is attached only as the exact file approved: its row and its SHA-256 must both match.
 */
export class DocumentStore {
  private readonly root: string;

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  /**
   * The current file of the document a step names by `acronym`, as a payload's file entry for `key`. M74-T6b2: the
   * document its version holds by id (else, a version from before, the user's of that acronym); one deleted since, or
   * with no current file: an error saying which.
   */
  async attach(prisma: PrismaClient, context: DocumentsNamed, acronym: string, key: string): Promise<FormFile> {
    const owner = { userId: context.userId };
    const held = context.documentIds ?? {};
    const document = Object.hasOwn(held, acronym)
      ? await documentResources.tryGet(prisma, owner, held[acronym])
      : await documentResources.byAcronym(prisma, owner, acronym);
    if (!document) throw new Error(`There is no document "${acronym}" any more: upload it on the Documents page and save the pipeline again`);
    const file = await documentResources.files.current(prisma, owner, document.documentId);
    if (!file) throw new Error(`The document "${acronym}" has no file: upload one on the Documents page`);
    return { key, document: acronym, documentFileId: file.documentFileId, sha256: file.sha256, filename: file.filename };
  }

  /** The current file of the document a step names and its content (file.read), checked against its SHA-256. */
  async read(prisma: PrismaClient, context: DocumentsNamed, acronym: string): Promise<{ file: FormFile; mimeType: string; buffer: Buffer }> {
    const file = await this.attach(prisma, context, acronym, "-");
    const { mimeType, buffer } = await this.approvedFile(prisma, context, file);
    return { file, mimeType, buffer };
  }

  /** The approved file, checked (the same file by its id, the same content), as the form gets it: under its own name. */
  async approvedFile(prisma: PrismaClient, context: Pick<StepContext, "userId">, file: FormFile): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
    const row = await documentResources.files.tryGet(prisma, { userId: context.userId }, file.documentFileId);
    if (!row || row.sha256 !== file.sha256) throw new Error(`The document "${file.document}" isn't the one you approved`);
    const path = resolve(this.root, row.path);
    const inside = relative(this.root, path);
    if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`The document "${file.document}" is outside the documents folder`);
    const content = await readFile(path);
    if (createHash("sha256").update(content).digest("hex") !== file.sha256) {
      throw new Error(`The file of "${file.document}" changed on disk since you approved it`);
    }
    return { name: row.filename, mimeType: row.mime, buffer: content };
  }
}
