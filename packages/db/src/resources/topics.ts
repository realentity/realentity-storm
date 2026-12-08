import { type Prisma, type Topic } from "../generated/prisma/client";
import { chosenAcronym, orNull, ownerWhere, StormNotFoundError, without, type Db, type NoArgs, type Owner, type UserOwner } from "./resolver";

/** What a read may ask for besides the row: its relations, or some of its fields. */
export type TopicShape = { select?: Prisma.TopicSelect | null; include?: Prisma.TopicInclude | null };
/** A list: in the owner's topics, with filters, an order and a page. */
export type TopicListArgs = Pick<Prisma.TopicFindManyArgs, "where" | "select" | "include" | "orderBy" | "take" | "skip">;

export type TopicSourceShape = { select?: Prisma.TopicSourceSelect | null; include?: Prisma.TopicSourceInclude | null };
export type TopicSourceListArgs = Pick<Prisma.TopicSourceFindManyArgs, "where" | "select" | "include" | "orderBy" | "take" | "skip">;

/** What a write may set: never the id, the owner or (M74-T6a2) the acronym. */
export type TopicData = Omit<Prisma.TopicUncheckedUpdateInput, "topicId" | "userId" | "acronym">;
export type TopicSourceData = Omit<Prisma.TopicSourceUncheckedUpdateInput, "topicSourceId" | "userId">;
const FIXED = ["topicId", "userId", "acronym"] as const;
/** M74-T6a2: what a draft's `topic:` says for no one topic. */
const RESERVED = ["auto", "none"];
const SOURCE_FIXED = ["topicSourceId", "userId"] as const;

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

/**
 * M74-T6a1, one way in for topics (docs/design.md §8.1) and their sources: the only code that queries them (the tables
 * Topics and TopicSources). Every call says whose they are about; one is reached by its id, or listed within the
 * owner's; writes by id.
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
};
