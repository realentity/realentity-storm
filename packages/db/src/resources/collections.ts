import { acronymProblem, titleFromAcronym } from "@realentity/storm-shared";
import { type Collection, type Prisma } from "../generated/prisma/client";
import { ownerWhere, StormAcronymTakenError, type Db, type NoArgs, type Owner, type UserOwner } from "./resolver";

/** A list of a collection's numbers kept over time: in the owner's, with filters, an order and the fields asked. */
export type DataPointListArgs = Pick<Prisma.DataPointFindManyArgs, "where" | "select" | "orderBy" | "take">;

/** A number of a key at a time, as data.history records it. */
export interface NewDataPoint {
  key: string;
  value: number;
  at: Date;
}

/**
 * M74-T6d1, one way in for collections (docs/design.md §9): the only code that queries them, the numbers a pipeline
 * keeps over time (data.history, M13: DataPoints; M77-T4: data.save's rows are retired). Every call says whose they
 * are about. M74-T6d2: a collection is its identity (Collections): reached by its id or, within the user's, by its
 * acronym; made by the first run that writes into it. Its numbers are reached only through it, within the owner's
 * collection.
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
