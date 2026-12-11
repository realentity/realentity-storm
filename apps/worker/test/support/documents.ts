import { type PrismaClient } from "@realentity/storm-db";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export const sha = (content: Buffer) => createHash("sha256").update(content).digest("hex");

/**
 * As the api stores an upload (M74-T6b2): the user's document of `acronym` (made when there is none), a new file of it
 * under DOCUMENTS_DIR with its SHA-256 (a PDF, or text: `.txt`), and the one before replaced.
 */
export async function storeDocument(prisma: PrismaClient, userId: string, dir: string, acronym: string, filename: string, content: Buffer) {
  const document =
    (await prisma.document.findUnique({ where: { userId_acronym: { userId, acronym } } })) ??
    (await prisma.document.create({ data: { userId, acronym, title: acronym } }));
  await prisma.documentFile.updateMany({ where: { documentId: document.documentId, replacedAt: null }, data: { replacedAt: new Date() } });
  const documentFileId = randomUUID();
  const text = filename.endsWith(".txt");
  const path = `${documentFileId}${text ? ".txt" : ".pdf"}`;
  await writeFile(join(dir, path), content);
  const file = await prisma.documentFile.create({
    data: { documentFileId, documentId: document.documentId, userId, filename, mime: text ? "text/plain" : "application/pdf", size: content.length, sha256: sha(content), path },
  });
  return { document, file };
}
