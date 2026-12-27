import { Prisma, type Topic, type TopicFact } from "../generated/prisma/client";
import {
  chosenAcronym,
  orNull,
  ownerAnd,
  ownerWhere,
  StormNotFoundError,
  vectorText,
  without,
  type Db,
  type NoArgs,
  type Owner,
  type UserOwner,
} from "./resolver";

/** What a read may ask for besides the row: its relations, or some of its fields. */
export type TopicShape = { select?: Prisma.TopicSelect | null; include?: Prisma.TopicInclude | null };
/** A list: in the owner's topics, with filters, an order and a page. */
export type TopicListArgs = Pick<Prisma.TopicFindManyArgs, "where" | "select" | "include" | "orderBy" | "take" | "skip">;

export type TopicSourceShape = { select?: Prisma.TopicSourceSelect | null; include?: Prisma.TopicSourceInclude | null };
export type TopicSourceListArgs = Pick<Prisma.TopicSourceFindManyArgs, "where" | "select" | "include" | "orderBy" | "take" | "skip">;

export type TopicFactListArgs = Pick<Prisma.TopicFactFindManyArgs, "where" | "select" | "include" | "orderBy" | "take" | "skip">;
export type TopicPassageListArgs = Pick<
  Prisma.TopicPassageFindManyArgs,
  "where" | "select" | "include" | "orderBy" | "take" | "skip" | "distinct"
>;

/** What a write may set: never the id, the owner or (M74-T6a2) the acronym. */
export type TopicData = Omit<Prisma.TopicUncheckedUpdateInput, "topicId" | "userId" | "acronym">;
export type TopicSourceData = Omit<Prisma.TopicSourceUncheckedUpdateInput, "topicSourceId" | "userId">;
const FIXED = ["topicId", "userId", "acronym"] as const;
/** M74-T6a2: what a draft's `topic:` says for no one topic. */
const RESERVED = ["auto", "none"];
const SOURCE_FIXED = ["topicSourceId", "userId"] as const;
/** A fact as a write sets it: never its id or owner. */
export type TopicFactData = Omit<Prisma.TopicFactUncheckedUpdateInput, "topicFactId" | "userId">;
export type NewTopicFact = Omit<Prisma.TopicFactUncheckedCreateInput, "topicFactId" | "userId">;
const FACT_FIXED = ["topicFactId", "userId"] as const;

async function get<A extends TopicShape = NoArgs>(
  db: Db,
  owner: Owner,
  topicId: string,
  args?: Prisma.SelectSubset<A, TopicShape>,
): Promise<Prisma.TopicGetPayload<A>> {
  const row = await db.topic.findFirst({ where: { topicId, ...ownerWhere(owner) }, ...(args as TopicShape) });
  if (!row) throw new StormNotFoundError(`topic ${topicId}`);
  return row as unknown as Prisma.TopicGetPayload<A>;
}

async function list<A extends TopicListArgs = NoArgs>(
  db: Db,
  owner: Owner,
  args?: Prisma.SelectSubset<A, TopicListArgs>,
): Promise<Prisma.TopicGetPayload<A>[]> {
  const asked = (args ?? {}) as TopicListArgs;
  const rows = await db.topic.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
  return rows as unknown as Prisma.TopicGetPayload<A>[];
}

async function getSource<A extends TopicSourceShape = NoArgs>(
  db: Db,
  owner: Owner,
  topicSourceId: string,
  args?: Prisma.SelectSubset<A, TopicSourceShape>,
): Promise<Prisma.TopicSourceGetPayload<A>> {
  const row = await db.topicSource.findFirst({ where: { topicSourceId, ...ownerWhere(owner) }, ...(args as TopicSourceShape) });
  if (!row) throw new StormNotFoundError(`topic source ${topicSourceId}`);
  return row as unknown as Prisma.TopicSourceGetPayload<A>;
}

async function listSources<A extends TopicSourceListArgs = NoArgs>(
  db: Db,
  owner: Owner,
  args?: Prisma.SelectSubset<A, TopicSourceListArgs>,
): Promise<Prisma.TopicSourceGetPayload<A>[]> {
  const asked = (args ?? {}) as TopicSourceListArgs;
  const rows = await db.topicSource.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
  return rows as unknown as Prisma.TopicSourceGetPayload<A>[];
}

async function listFacts<A extends TopicFactListArgs = NoArgs>(
  db: Db,
  owner: Owner,
  args?: Prisma.SelectSubset<A, TopicFactListArgs>,
): Promise<Prisma.TopicFactGetPayload<A>[]> {
  const asked = (args ?? {}) as TopicFactListArgs;
  const rows = await db.topicFact.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
  return rows as unknown as Prisma.TopicFactGetPayload<A>[];
}

async function listPassages<A extends TopicPassageListArgs = NoArgs>(
  db: Db,
  owner: Owner,
  args?: Prisma.SelectSubset<A, TopicPassageListArgs>,
): Promise<Prisma.TopicPassageGetPayload<A>[]> {
  const asked = (args ?? {}) as TopicPassageListArgs;
  const rows = await db.topicPassage.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
  return rows as unknown as Prisma.TopicPassageGetPayload<A>[];
}

/** A passage of a topic's source as a draft gets it (M43-T4): where it is, and its text. */
export interface FoundPassageRow {
  topicId: string;
  kind: string;
  title: string;
  location: string;
  path: string;
  ref: string;
  heading: string;
  text: string;
}

/** A new passage of a source's file (M43-T3): where it is in the file, and its vector when one was made. */
export interface NewTopicPassage {
  path: string;
  /** DRIVE: the file's id. */
  documentId: string | null;
  ref: string;
  refDate: Date;
  heading: string;
  ordinal: number;
  text: string;
  /** The vector and the model that made it; none: found by its words only. */
  embedding: { vector: readonly number[]; model: string } | null;
}

/** A passage's source, its kind, title and location, and where in it the passage is: what a draft cites. */
const PASSAGE_COLUMNS = Prisma.sql`p."topicId", s."kind"::text AS "kind", s."title", s."location", p."path", p."ref", p."heading", p."text"`;
const PASSAGES_FROM = Prisma.sql`"TopicPassages" p JOIN "TopicSources" s ON s."topicSourceId" = p."topicSourceId"`;

/**
 * M74-T6a1, one way in for topics (docs/design.md §8.1) and their sources: the only code that queries them (the tables
 * Topics and TopicSources). Every call says whose they are about; one is reached by its id, or listed within the
 * owner's; writes by id. M74-T9e: their facts and their sources' passages too (TopicFacts, TopicPassages).
 */
export const topics = {
  /** The owner's topic by its id; or `StormNotFoundError`. */
  get,
  tryGet: <A extends TopicShape = NoArgs>(db: Db, owner: Owner, topicId: string, args?: Prisma.SelectSubset<A, TopicShape>) =>
    orNull(get(db, owner, topicId, args)),

  /** The user's topic of this name (unique in any case, citext), to see that a name is free; or null. */
  named: (db: Db, owner: UserOwner, name: string): Promise<Topic | null> =>
    db.topic.findUnique({ where: { userId_name: { userId: owner.userId, name } } }),

  /** The owner's topics, with filters. */
  list,
  count: (db: Db, owner: Owner, where: Prisma.TopicWhereInput = {}) => db.topic.count({ where: { AND: [where, ownerWhere(owner)] } }),

  /** The user's topics with these acronyms (M74-T6a2): what a pipeline names, to hold by id. */
  byAcronyms: (db: Db, owner: UserOwner, acronyms: readonly string[]) =>
    db.topic.findMany({ where: { userId: owner.userId, acronym: { in: [...acronyms] } }, select: { topicId: true, acronym: true } }),

  /**
   * A new topic of the owner's. M74-T6a2: its acronym as asked (refused when it isn't one, or is taken:
   * StormAcronymTakenError), else made from its name, free among the user's topics (`acme_2`).
   */
  async create<A extends TopicShape = NoArgs>(
    db: Db,
    owner: UserOwner,
    data: Omit<Prisma.TopicUncheckedCreateInput, "topicId" | "userId" | "acronym">,
    args?: Prisma.SelectSubset<A, TopicShape>,
    acronym?: string,
  ): Promise<Prisma.TopicGetPayload<A>> {
    const taken = await db.topic.findMany({ where: { userId: owner.userId }, select: { acronym: true } });
    // A draft's `topic:` says "auto" and "none" for no one topic: never a topic's.
    const free = chosenAcronym(acronym, data.name, "topic", new Set([...taken.map((t) => t.acronym), ...RESERVED]));
    const row = await db.topic.create({ data: { ...without(data, FIXED), userId: owner.userId, acronym: free }, ...(args as TopicShape) });
    return row as unknown as Prisma.TopicGetPayload<A>;
  },

  /** Changes the owner's topic (by its id). */
  update: (db: Db, owner: Owner, topicId: string, data: TopicData): Promise<Topic> =>
    db.topic.update({ where: { topicId, ...ownerWhere(owner) }, data: without(data, FIXED) }),

  /** Deletes the owner's topic (by its id): its directions, facts, sources and the rest go with it. */
  async delete(db: Db, owner: Owner, topicId: string): Promise<void> {
    await db.topic.delete({ where: { topicId, ...ownerWhere(owner) } });
  },

  sources: {
    /** The owner's topic source by its id; or `StormNotFoundError`. */
    get: getSource,
    tryGet: <A extends TopicSourceShape = NoArgs>(
      db: Db,
      owner: Owner,
      topicSourceId: string,
      args?: Prisma.SelectSubset<A, TopicSourceShape>,
    ) => orNull(getSource(db, owner, topicSourceId, args)),

    /** The owner's topic sources, with filters. */
    list: listSources,
    /** The first of the owner's topic sources that the filters answer, in the order asked; or null. */
    async first<A extends TopicSourceListArgs = NoArgs>(
      db: Db,
      owner: Owner,
      args?: Prisma.SelectSubset<A, TopicSourceListArgs>,
    ): Promise<Prisma.TopicSourceGetPayload<A> | null> {
      const [row] = await listSources(db, owner, { ...(args as TopicSourceListArgs), take: 1 });
      return (row ?? null) as Prisma.TopicSourceGetPayload<A> | null;
    },
    count: (db: Db, owner: Owner, where: Prisma.TopicSourceWhereInput = {}) =>
      db.topicSource.count({ where: { AND: [where, ownerWhere(owner)] } }),

    /** How many sources each of these topics has (a topic without any is left out). */
    countsByTopic: (db: Db, owner: Owner, topicIds: readonly string[]) =>
      db.topicSource.groupBy({ by: ["topicId"], where: { ...ownerWhere(owner), topicId: { in: [...topicIds] } }, _count: { _all: true } }),

    /** A new source of one of the owner's topics. */
    async create<A extends TopicSourceShape = NoArgs>(
      db: Db,
      owner: UserOwner,
      data: Omit<Prisma.TopicSourceUncheckedCreateInput, "topicSourceId" | "userId">,
      args?: Prisma.SelectSubset<A, TopicSourceShape>,
    ): Promise<Prisma.TopicSourceGetPayload<A>> {
      const row = await db.topicSource.create({
        data: { ...without(data, SOURCE_FIXED), userId: owner.userId },
        ...(args as TopicSourceShape),
      });
      return row as unknown as Prisma.TopicSourceGetPayload<A>;
    },

    /** Changes the owner's topic source (by its id). Not awaited here: it can go in a batch transaction. */
    update: <A extends TopicSourceShape = NoArgs>(
      db: Db,
      owner: Owner,
      topicSourceId: string,
      data: TopicSourceData,
      args?: Prisma.SelectSubset<A, TopicSourceShape>,
    ): Prisma.PrismaPromise<Prisma.TopicSourceGetPayload<A>> =>
      db.topicSource.update({
        where: { topicSourceId, ...ownerWhere(owner) },
        data: without(data, SOURCE_FIXED),
        ...(args as TopicSourceShape),
      }) as unknown as Prisma.PrismaPromise<Prisma.TopicSourceGetPayload<A>>,

    /** Deletes the owner's topic source (by its id): its passages go with it. */
    async delete(db: Db, owner: Owner, topicSourceId: string): Promise<void> {
      await db.topicSource.delete({ where: { topicSourceId, ...ownerWhere(owner) } });
    },

    /** The owner's MAILBOX sources that read this email account gone (M50-T16). */
    async removeMailboxesOf(db: Db, owner: Owner, emailAccountId: string): Promise<void> {
      await db.topicSource.deleteMany({ where: { ...ownerWhere(owner), kind: "MAILBOX", emailAccountId } });
    },
  },

  /**
   * M74-T9e: the topics' facts (M42-T1, docs/design.md §8.1), within the owner's; written by their id, never their id or
   * owner. The changes to them are recorded by topic-memory, which writes them through here, in its transactions. M74-T9d:
   * their vectors (M44-T9), made when a draft first needs them.
   */
  facts: {
    /** The owner's fact by its id; or null. */
    tryGet: (db: Db, owner: Owner, topicFactId: string): Promise<TopicFact | null> =>
      db.topicFact.findFirst({ where: { topicFactId, ...ownerWhere(owner) } }),

    /** The owner's facts, with filters. */
    list: listFacts,
    /** The first of the owner's facts that the filters answer, in the order asked; or null. */
    async first<A extends TopicFactListArgs = NoArgs>(
      db: Db,
      owner: Owner,
      args?: Prisma.SelectSubset<A, TopicFactListArgs>,
    ): Promise<Prisma.TopicFactGetPayload<A> | null> {
      const [row] = await listFacts(db, owner, { ...(args as TopicFactListArgs), take: 1 });
      return (row ?? null) as Prisma.TopicFactGetPayload<A> | null;
    },

    /** How many of the owner's facts each of these topics has that the filters answer (a topic without any is left out). */
    countsByTopic: (db: Db, owner: Owner, topicIds: readonly string[], where: Prisma.TopicFactWhereInput = {}) =>
      db.topicFact.groupBy({
        by: ["topicId"],
        where: { AND: [where, { topicId: { in: [...topicIds] } }, ownerWhere(owner)] },
        _count: { _all: true },
      }),

    /** A new fact of the user's. */
    create: (db: Db, owner: UserOwner, data: NewTopicFact): Promise<TopicFact> =>
      db.topicFact.create({ data: { ...without(data, FACT_FIXED), userId: owner.userId } }),

    /** Changes the owner's fact (by its id). */
    update: (db: Db, owner: Owner, topicFactId: string, data: TopicFactData): Promise<TopicFact> =>
      db.topicFact.update({ where: { topicFactId, ...ownerWhere(owner) }, data: without(data, FACT_FIXED) }),

    /** Deletes the owner's fact (by its id). */
    async delete(db: Db, owner: Owner, topicFactId: string): Promise<void> {
      await db.topicFact.delete({ where: { topicFactId, ...ownerWhere(owner) } });
    },

    /** The user's fact (by its id) as it was, made again under that id if it is gone (an undo). Another user's is left as it is. */
    async restore(db: Db, owner: UserOwner, topicFactId: string, data: NewTopicFact): Promise<void> {
      const kept = without(data, FACT_FIXED);
      await db.topicFact.upsert({
        where: { topicFactId, userId: owner.userId },
        create: { ...kept, topicFactId, userId: owner.userId },
        update: kept,
      });
    },

    /**
     * The owner's fact (by its id) embedded: its vector, the model that made it and the text it is of (`about: statement`).
     * How many it changed (0 or 1). Not awaited here: it can go in a batch transaction.
     */
    setEmbedding: (
      db: Db,
      owner: Owner,
      topicFactId: string,
      embedding: { vector: readonly number[]; model: string; of: string },
    ): Prisma.PrismaPromise<number> =>
      db.$executeRaw`
        UPDATE "TopicFacts" SET "embedding" = ${vectorText(embedding.vector)}::vector, "embeddingModel" = ${embedding.model},
          "embeddingOf" = ${embedding.of}
        WHERE "topicFactId" = ${topicFactId}::uuid ${ownerAnd(owner)}`,

    /** How far each of the owner's facts (of these ids) with a vector of this model is from a vector (cosine distance). */
    distances: (
      db: Db,
      owner: Owner,
      topicFactIds: readonly string[],
      model: string,
      vector: readonly number[],
    ): Promise<{ topicFactId: string; distance: number }[]> =>
      db.$queryRaw<{ topicFactId: string; distance: number }[]>`
        SELECT "topicFactId", ("embedding" <=> ${vectorText(vector)}::vector)::float8 AS "distance"
        FROM "TopicFacts"
        WHERE "topicFactId" = ANY(${[...topicFactIds]}::uuid[]) AND "embeddingModel" = ${model} ${ownerAnd(owner)}`,
  },

  /**
   * M74-T9d: the passages of the topics' sources (M43-T3, M43-T4), found by their vectors or their words. M74-T9e: listed
   * and counted within the owner's, and removed or moved with their source.
   */
  passages: {
    /** The owner's passages, with filters. */
    list: listPassages,
    count: (db: Db, owner: Owner, where: Prisma.TopicPassageWhereInput = {}) =>
      db.topicPassage.count({ where: { AND: [where, ownerWhere(owner)] } }),

    /**
     * Removes the owner's passages of a source (by its id) that the filters answer. Not awaited here: it can go in a batch
     * transaction with the passages that replace them.
     */
    removeOfSource: (
      db: Db,
      owner: Owner,
      topicSourceId: string,
      where: Prisma.TopicPassageWhereInput = {},
    ): Prisma.PrismaPromise<Prisma.BatchPayload> =>
      db.topicPassage.deleteMany({ where: { AND: [where, { topicSourceId }, ownerWhere(owner)] } }),

    /** The owner's passages of a source (by its id) go with it to another topic. */
    async moveWithSource(db: Db, owner: Owner, topicSourceId: string, topicId: string): Promise<void> {
      await db.topicPassage.updateMany({ where: { topicSourceId, ...ownerWhere(owner) }, data: { topicId } });
    },

    /** The user's passages of these topics with a vector of this model closest to a vector (cosine), the closest first, at most `limit`. */
    closest: (
      db: Db,
      owner: UserOwner,
      topicIds: readonly string[],
      model: string,
      vector: readonly number[],
      limit: number,
    ): Promise<FoundPassageRow[]> =>
      db.$queryRaw<FoundPassageRow[]>`
        SELECT ${PASSAGE_COLUMNS}
        FROM ${PASSAGES_FROM}
        WHERE p."userId" = ${owner.userId}::uuid AND p."topicId" = ANY(${[...topicIds]}::uuid[]) AND p."embeddingModel" = ${model}
        ORDER BY p."embedding" <=> ${vectorText(vector)}::vector
        LIMIT ${limit}`,

    /**
     * The user's passages of these topics that a full-text query (`to_tsquery('simple', …)`: any language, no stemming)
     * answers, the best ranked first (then by path and place in the file), at most `limit`.
     */
    matching: (db: Db, owner: UserOwner, topicIds: readonly string[], query: string, limit: number): Promise<FoundPassageRow[]> =>
      db.$queryRaw<FoundPassageRow[]>`
        SELECT ${PASSAGE_COLUMNS}
        FROM ${PASSAGES_FROM}
        WHERE p."userId" = ${owner.userId}::uuid AND p."topicId" = ANY(${[...topicIds]}::uuid[])
          AND to_tsvector('simple', p."heading" || ' ' || p."text") @@ to_tsquery('simple', ${query})
        ORDER BY ts_rank(to_tsvector('simple', p."heading" || ' ' || p."text"), to_tsquery('simple', ${query})) DESC, p."path", p."ordinal"
        LIMIT ${limit}`,

    /**
     * A new passage of the user's topic source (by its id), of its topic. Another user's source gets none. How many it
     * added (0 or 1). Not awaited here: it goes in a batch transaction with the passages it replaces.
     */
    add: (db: Db, owner: UserOwner, topicSourceId: string, passage: NewTopicPassage): Prisma.PrismaPromise<number> =>
      db.$executeRaw`
        INSERT INTO "TopicPassages" ("topicPassageId", "userId", "topicId", "topicSourceId", "path", "documentId", "ref", "refDate", "heading", "ordinal", "text", "embedding", "embeddingModel")
        SELECT gen_random_uuid(), s."userId", s."topicId", s."topicSourceId", ${passage.path}, ${passage.documentId}, ${passage.ref},
               ${passage.refDate}::timestamp(3), ${passage.heading}, ${passage.ordinal}::integer, ${passage.text},
               ${passage.embedding ? vectorText(passage.embedding.vector) : null}::vector, ${passage.embedding?.model ?? null}
        FROM "TopicSources" s
        WHERE s."topicSourceId" = ${topicSourceId}::uuid AND s."userId" = ${owner.userId}::uuid`,
  },
};
