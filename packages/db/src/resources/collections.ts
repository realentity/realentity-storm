import { acronymProblem, titleFromAcronym } from "@realentity/storm-shared";
import { type Collection, type Prisma } from "../generated/prisma/client";
import { ownerWhere, StormAcronymTakenError, type Db, type NoArgs, type Owner, type UserOwner } from "./resolver";

/** A list of a collection's rows: in the owner's, with filters, an order and the fields asked. */
export type DataRecordListArgs = Pick<Prisma.DataRecordFindManyArgs, "where" | "select" | "orderBy" | "take">;

/** A list of a collection's numbers kept over time: in the owner's, with filters, an order and the fields asked. */
export type DataPointListArgs = Pick<Prisma.DataPointFindManyArgs, "where" | "select" | "orderBy" | "take">;

/** A collection with how many rows it keeps (removed ones too). */
export type CollectionWithCount = Collection & { records: number };

/** A number of a key at a time, as data.history records it. */
export interface NewDataPoint {
  key: string;
  value: number;
  at: Date;
}

/**
 * M74-T6d1, one way in for collections (docs/design.md §9): the only code that queries them, the lists of the user's a
 * pipeline keeps by key (data.save's `collection`, M13: the table DataRecords) and the numbers it keeps over time
 * (data.history, M13: DataPoints). Every call says whose they are about. M74-T6d2: a collection is its identity
 * (Collections): reached by its id or, within the user's, by its acronym; made by the first run that writes into it.
 * Its rows and numbers are reached only through it: listed within the owner's collection, a row written by its key
 * there, or by its id within the owner's.
 */
export const collections = {
  /** The owner's collection by its id; or null. */
  tryGet: (db: Db, owner: Owner, collectionId: string): Promise<Collection | null> =>
    db.collection.findFirst({ where: { collectionId, ...ownerWhere(owner) } }),

  /** The user's collection of this acronym; or null: none yet. */
  byAcronym: (db: Db, owner: UserOwner, acronym: string): Promise<Collection | null> =>
    db.collection.findUnique({ where: { userId_acronym: { userId: owner.userId, acronym } } }),

  /** The user's collections with these acronyms (M74-T6d2): what a pipeline names, to hold by id. */
  byAcronyms: (db: Db, owner: UserOwner, acronyms: readonly string[]) =>
    db.collection.findMany({ where: { userId: owner.userId, acronym: { in: [...acronyms] } }, select: { collectionId: true, acronym: true } }),

  /** The owner's collections, by acronym, each with how many rows it keeps (removed ones too). */
  async list(db: Db, owner: Owner): Promise<CollectionWithCount[]> {
    const rows = await db.collection.findMany({ where: ownerWhere(owner), include: { _count: { select: { records: true } } }, orderBy: { acronym: "asc" } });
    return rows.map(({ _count, ...collection }) => ({ ...collection, records: _count.records }));
  },

  /**
   * The user's collection of this acronym, made if there is none (M74-T6d2: by the first run that writes into it), its
   * title made from its acronym. One that isn't an acronym is refused (StormAcronymTakenError).
   */
  make(db: Db, owner: UserOwner, acronym: string): Promise<Collection> {
    const problem = acronymProblem(acronym);
    if (problem) return Promise.reject(new StormAcronymTakenError(problem));
    return db.collection.upsert({
      where: { userId_acronym: { userId: owner.userId, acronym } },
      create: { userId: owner.userId, acronym, title: titleFromAcronym(acronym) },
      update: {},
    });
  },

  records: {
    /** The rows of the owner's collection, with filters. */
    async list<A extends DataRecordListArgs = NoArgs>(
      db: Db,
      owner: Owner,
      collectionId: string,
      args?: Prisma.SelectSubset<A, DataRecordListArgs>,
    ): Promise<Prisma.DataRecordGetPayload<A>[]> {
      const asked = (args ?? {}) as DataRecordListArgs;
      const rows = await db.dataRecord.findMany({ ...asked, where: { AND: [asked.where ?? {}, { collectionId }, ownerWhere(owner)] } });
      return rows as unknown as Prisma.DataRecordGetPayload<A>[];
    },

    /**
     * Saves an item as the row of this key in the user's collection (seen now): a new one first seen now, or one there
     * changed and back if it was removed. Through the collection, so one of another user's is refused (not found). Not
     * awaited here: it can go in a batch transaction.
     */
    save: (db: Db, owner: UserOwner, collectionId: string, key: string, value: Prisma.InputJsonValue, now: Date): Prisma.PrismaPromise<unknown> =>
      db.collection.update({
        where: { collectionId, userId: owner.userId },
        data: {
          records: {
            upsert: {
              where: { collectionId_key: { collectionId, key } },
              create: { userId: owner.userId, key, value, firstSeenAt: now, lastSeenAt: now },
              update: { value, lastSeenAt: now, removedAt: null },
            },
          },
        },
        select: { collectionId: true },
      }),

    /**
     * Marks rows of the owner's collection (by their ids) removed at `now`. How many it marked. Not awaited here: it can go
     * in a batch transaction.
     */
    markRemoved: (db: Db, owner: Owner, collectionId: string, dataRecordIds: readonly string[], now: Date): Prisma.PrismaPromise<Prisma.BatchPayload> =>
      db.dataRecord.updateMany({ where: { dataRecordId: { in: [...dataRecordIds] }, collectionId, ...ownerWhere(owner) }, data: { removedAt: now } }),
  },

  points: {
    /** The numbers of the owner's collection, with filters. */
    async list<A extends DataPointListArgs = NoArgs>(
      db: Db,
      owner: Owner,
      collectionId: string,
      args?: Prisma.SelectSubset<A, DataPointListArgs>,
    ): Promise<Prisma.DataPointGetPayload<A>[]> {
      const asked = (args ?? {}) as DataPointListArgs;
      const rows = await db.dataPoint.findMany({ ...asked, where: { AND: [asked.where ?? {}, { collectionId }, ownerWhere(owner)] } });
      return rows as unknown as Prisma.DataPointGetPayload<A>[];
    },

    /**
     * Records numbers in the user's collection: only their key, value and time. Through the collection, so one of another
     * user's is refused (not found). How many it recorded.
     */
    async add(db: Db, owner: UserOwner, collectionId: string, points: readonly NewDataPoint[]): Promise<number> {
      await db.collection.update({
        where: { collectionId, userId: owner.userId },
        data: { points: { createMany: { data: points.map(({ key, value, at }) => ({ userId: owner.userId, key, value, at })) } } },
        select: { collectionId: true },
      });
      return points.length;
    },

    /** Keeps only the latest `keep` numbers of a key in the owner's collection; the older ones go. How many went. */
    async keepLatest(db: Db, owner: Owner, collectionId: string, key: string, keep: number): Promise<number> {
      const old = await db.dataPoint.findMany({
        where: { collectionId, key, ...ownerWhere(owner) },
        orderBy: { at: "desc" },
        skip: keep,
        select: { dataPointId: true },
      });
      if (!old.length) return 0;
      const gone = await db.dataPoint.deleteMany({ where: { dataPointId: { in: old.map((p) => p.dataPointId) }, ...ownerWhere(owner) } });
      return gone.count;
    },
  },
};
