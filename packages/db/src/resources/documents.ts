import { type Document, type Prisma } from "../generated/prisma/client";
import { orNull, ownerWhere, StormNotFoundError, without, type Db, type Owner, type UserOwner } from "./resolver";

/** A list: in the owner's documents, with filters, an order and a page. */
export type DocumentListArgs = Pick<Prisma.DocumentFindManyArgs, "where" | "orderBy" | "take" | "skip">;

/** What a write may set: never the id or the owner. */
const FIXED = ["documentId", "userId"] as const;

async function get(db: Db, owner: Owner, documentId: string): Promise<Document> {
  const row = await db.document.findFirst({ where: { documentId, ...ownerWhere(owner) } });
  if (!row) throw new StormNotFoundError(`document ${documentId}`);
  return row;
}

/**
 * M74-T6b1, one way in for documents (M10): the only code that queries them (the table Documents). Every call says whose
 * they are about; one is reached by its id (any version, replaced or not), or the current one by its name.
 */
export const documents = {
  /** The owner's document by its id, replaced or not; or null. */
  tryGet: (db: Db, owner: Owner, documentId: string): Promise<Document | null> => orNull(get(db, owner, documentId)),

  /** The owner's current document of this name (not replaced, the newest); or null. */
  current: (db: Db, owner: Owner, name: string): Promise<Document | null> =>
    db.document.findFirst({ where: { ...ownerWhere(owner), name, replacedAt: null }, orderBy: { dateCreated: "desc" } }),

  /** The owner's documents, with filters. */
  list: (db: Db, owner: Owner, args: DocumentListArgs = {}): Promise<Document[]> =>
    db.document.findMany({ ...args, where: { AND: [args.where ?? {}, ownerWhere(owner)] } }),

  /**
   * A new document of the owner's, under the id its file was stored by. Not awaited here: it can go in a batch
   * transaction.
   */
  create: (
    db: Db,
    owner: UserOwner,
    documentId: string,
    data: Omit<Prisma.DocumentUncheckedCreateInput, "documentId" | "userId">,
  ): Prisma.PrismaPromise<Document> => db.document.create({ data: { ...without(data, FIXED), documentId, userId: owner.userId } }),

  /**
   * Marks the owner's current document of this name replaced (now): no longer offered, its row and file stay. How many
   * it marked. Not awaited here: it can go in a batch transaction.
   */
  replace: (db: Db, owner: Owner, name: string): Prisma.PrismaPromise<Prisma.BatchPayload> =>
    db.document.updateMany({ where: { ...ownerWhere(owner), name, replacedAt: null }, data: { replacedAt: new Date() } }),
};
