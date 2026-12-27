import { type Document, type DocumentFile, type Prisma } from "../generated/prisma/client";
import { chosenAcronym, orNull, ownerWhere, StormNotFoundError, without, type Db, type Owner, type UserOwner } from "./resolver";

/** A document with its current file (none: removed, or never uploaded). */
export type DocumentWithFile = Document & { file: DocumentFile | null };

/** What a write may set: never the id, the owner or (M74-T6b2) the acronym. */
const FIXED = ["documentId", "userId", "acronym"] as const;
const FILE_FIXED = ["documentFileId", "documentId", "userId"] as const;

/** M74-T6b2: a document's current file is its newest not replaced. */
const CURRENT = { where: { replacedAt: null }, orderBy: { dateCreated: "desc" }, take: 1 } as const;

async function get(db: Db, owner: Owner, documentId: string): Promise<Document> {
  const row = await db.document.findFirst({ where: { documentId, ...ownerWhere(owner) } });
  if (!row) throw new StormNotFoundError(`document ${documentId}`);
  return row;
}

async function getFile(db: Db, owner: Owner, documentFileId: string): Promise<DocumentFile> {
  const row = await db.documentFile.findFirst({ where: { documentFileId, ...ownerWhere(owner) } });
  if (!row) throw new StormNotFoundError(`document file ${documentFileId}`);
  return row;
}

/**
 * M74-T6b1, one way in for documents (M10): the only code that queries them (the tables Documents and DocumentFiles).
 * Every call says whose they are about. M74-T6b2: a document is reached by its id or, within the user's, by its
 * acronym; its files by their id (any version, replaced or not), or the current one of a document.
 */
export const documents = {
  /** The owner's document by its id; or null. */
  tryGet: (db: Db, owner: Owner, documentId: string): Promise<Document | null> => orNull(get(db, owner, documentId)),

  /** The user's document of this acronym; or null. */
  byAcronym: (db: Db, owner: UserOwner, acronym: string): Promise<Document | null> =>
    db.document.findUnique({ where: { userId_acronym: { userId: owner.userId, acronym } } }),

  /** The user's documents with these acronyms (M74-T6b2): what a pipeline names, to hold by id. */
  byAcronyms: (db: Db, owner: UserOwner, acronyms: readonly string[]) =>
    db.document.findMany({ where: { userId: owner.userId, acronym: { in: [...acronyms] } }, select: { documentId: true, acronym: true } }),

  /** The owner's documents, by title, each with its current file. */
  async list(db: Db, owner: Owner): Promise<DocumentWithFile[]> {
    const rows = await db.document.findMany({ where: ownerWhere(owner), include: { files: CURRENT }, orderBy: [{ title: "asc" }, { acronym: "asc" }] });
    return rows.map(({ files, ...document }) => ({ ...document, file: files[0] ?? null }));
  },

  /**
   * A new document of the owner's, without a file yet. M74-T6b2: its acronym as asked (refused when it isn't one, or is
   * taken: StormAcronymTakenError), else made from its title, free among the user's documents (`cv_main_2`).
   */
  async create(db: Db, owner: UserOwner, data: { title: string }, acronym?: string): Promise<Document> {
    const taken = await db.document.findMany({ where: { userId: owner.userId }, select: { acronym: true } });
    const free = chosenAcronym(acronym, data.title, "document", new Set(taken.map((d) => d.acronym)));
    return db.document.create({ data: { ...without(data, FIXED), userId: owner.userId, acronym: free } });
  },

  /** Changes the owner's document (by its id): its title; never its acronym. */
  update: (db: Db, owner: Owner, documentId: string, data: { title?: string }): Promise<Document> =>
    db.document.update({ where: { documentId, ...ownerWhere(owner) }, data: without(data, FIXED) }),

  files: {
    /** The owner's file by its id, replaced or not (an approved payload names it); or null. */
    tryGet: (db: Db, owner: Owner, documentFileId: string): Promise<DocumentFile | null> => orNull(getFile(db, owner, documentFileId)),

    /** Which of these paths on disk (relative to DOCUMENTS_DIR) a file of the owner's documents is at, replaced or not. */
    known: async (db: Db, owner: Owner, paths: readonly string[]): Promise<Set<string>> =>
      new Set((await db.documentFile.findMany({ where: { path: { in: [...paths] }, ...ownerWhere(owner) }, select: { path: true } })).map((f) => f.path)),

    /** The current file of the owner's document: the newest not replaced; or null. */
    current: (db: Db, owner: Owner, documentId: string): Promise<DocumentFile | null> =>
      db.documentFile.findFirst({ where: { documentId, ...ownerWhere(owner), replacedAt: null }, orderBy: { dateCreated: "desc" } }),

    /**
     * A new file of the user's document, under the id it was stored by: through the document, so one of another user's
     * is refused (not found). Not awaited here: it can go in a batch transaction. Its `files` hold the one made.
     */
    create: (
      db: Db,
      owner: UserOwner,
      documentId: string,
      documentFileId: string,
      data: Omit<Prisma.DocumentFileUncheckedCreateInput, "documentFileId" | "documentId" | "userId">,
    ): Prisma.PrismaPromise<Document & { files: DocumentFile[] }> =>
      db.document.update({
        where: { documentId, userId: owner.userId },
        data: { files: { create: { ...without(data, FILE_FIXED), documentFileId, userId: owner.userId } } },
        include: { files: { where: { documentFileId } } },
      }),

    /**
     * Marks the current file of the owner's document replaced (now): no longer offered, its row and file stay. How many
     * it marked. Not awaited here: it can go in a batch transaction.
     */
    replace: (db: Db, owner: Owner, documentId: string): Prisma.PrismaPromise<Prisma.BatchPayload> =>
      db.documentFile.updateMany({ where: { documentId, ...ownerWhere(owner), replacedAt: null }, data: { replacedAt: new Date() } }),
  },
};
