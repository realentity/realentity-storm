import { type Prisma } from "../generated/prisma/client";
import { ownerWhere, type Db, type NoArgs, type Owner, type UserOwner } from "./resolver";

/** A list of a collection's rows: in the owner's, with filters, an order and the fields asked. */
export type DataRecordListArgs = Pick<Prisma.DataRecordFindManyArgs, "where" | "select" | "orderBy" | "take">;

/** A list of the numbers kept over time: in the owner's, with filters, an order and the fields asked. */
export type DataPointListArgs = Pick<Prisma.DataPointFindManyArgs, "where" | "select" | "orderBy" | "take">;

/** A number of a key at a time, as data.history records it. */
export interface NewDataPoint {
  key: string;
  value: number;
  at: Date;
}

/**
 * M74-T6d1, one way in for collections (docs/design.md §9): the only code that queries them, the lists of the user's a
 * pipeline keeps by key (data.save's `collection`, M13: the table DataRecords) and the numbers it keeps over time
 * (data.history, M13: DataPoints). Every call says whose they are about; a row is written by its collection and key, or
 * by its id within the owner's.
 */
export const collections = {
  records: {
    /** The owner's rows, of every collection, with filters. */
    async list<A extends DataRecordListArgs = NoArgs>(
      db: Db,
      owner: Owner,
      args?: Prisma.SelectSubset<A, DataRecordListArgs>,
    ): Promise<Prisma.DataRecordGetPayload<A>[]> {
      const asked = (args ?? {}) as DataRecordListArgs;
      const rows = await db.dataRecord.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
      return rows as unknown as Prisma.DataRecordGetPayload<A>[];
    },

    /** The owner's collections, by name, each with how many rows it has (removed ones too). */
    async counts(db: Db, owner: Owner): Promise<{ collection: string; count: number }[]> {
      const groups = await db.dataRecord.groupBy({ by: ["collection"], where: ownerWhere(owner), _count: { _all: true }, orderBy: { collection: "asc" } });
      return groups.map((g) => ({ collection: g.collection, count: g._count._all }));
    },

    /**
     * Saves an item as the user's row of this key in the collection (seen now): a new one first seen now, or one there
     * changed and back if it was removed. Not awaited here: it can go in a batch transaction.
     */
    save: (
      db: Db,
      owner: UserOwner,
      at: { collection: string; key: string },
      value: Prisma.InputJsonValue,
      now: Date,
    ): Prisma.PrismaPromise<unknown> =>
      db.dataRecord.upsert({
        where: { userId_collection_key: { userId: owner.userId, collection: at.collection, key: at.key } },
        create: { userId: owner.userId, collection: at.collection, key: at.key, value, firstSeenAt: now, lastSeenAt: now },
        update: { value, lastSeenAt: now, removedAt: null },
      }),

    /** Marks the owner's rows (by their ids) removed at `now`. How many it marked. Not awaited here: it can go in a batch transaction. */
    markRemoved: (db: Db, owner: Owner, dataRecordIds: readonly string[], now: Date): Prisma.PrismaPromise<Prisma.BatchPayload> =>
      db.dataRecord.updateMany({ where: { dataRecordId: { in: [...dataRecordIds] }, ...ownerWhere(owner) }, data: { removedAt: now } }),
  },

  points: {
    /** The owner's numbers, of every collection, with filters. */
    async list<A extends DataPointListArgs = NoArgs>(
      db: Db,
      owner: Owner,
      args?: Prisma.SelectSubset<A, DataPointListArgs>,
    ): Promise<Prisma.DataPointGetPayload<A>[]> {
      const asked = (args ?? {}) as DataPointListArgs;
      const rows = await db.dataPoint.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
      return rows as unknown as Prisma.DataPointGetPayload<A>[];
    },

    /** Records the user's numbers in the collection: only their key, value and time. How many it recorded. */
    add: (db: Db, owner: UserOwner, collection: string, points: readonly NewDataPoint[]): Prisma.PrismaPromise<Prisma.BatchPayload> =>
      db.dataPoint.createMany({ data: points.map(({ key, value, at }) => ({ userId: owner.userId, collection, key, value, at })) }),

    /** Keeps only the latest `keep` of the owner's numbers of a key in the collection; the older ones go. How many went. */
    async keepLatest(db: Db, owner: Owner, collection: string, key: string, keep: number): Promise<number> {
      const old = await db.dataPoint.findMany({
        where: { collection, key, ...ownerWhere(owner) },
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
