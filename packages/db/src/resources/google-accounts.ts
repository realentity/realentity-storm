import { type GoogleAccount, type Prisma } from "../generated/prisma/client";
import { ownerWhere, without, type Db, type NoArgs, type Owner, type UserOwner } from "./resolver";

/** What a read may ask for besides the row: some of its fields (the api reads its state only, never the sealed token). */
export type GoogleAccountShape = { select?: Prisma.GoogleAccountSelect | null };

/** The first of the owner's Google accounts a filter and an order give, with the fields asked. */
export type GoogleAccountFirstArgs = Pick<Prisma.GoogleAccountFindFirstArgs, "where" | "select" | "orderBy">;

/** A list: in the owner's Google accounts, with filters, an order, a page and the fields asked. */
export type GoogleAccountListArgs = Pick<Prisma.GoogleAccountFindManyArgs, "where" | "select" | "orderBy" | "take">;

/** What a new Google account holds: never its id (the caller's, sealed into its refresh token as the AAD) or its owner. */
export type NewGoogleAccount = Omit<Prisma.GoogleAccountUncheckedCreateInput, "googleAccountId" | "userId">;

/** What a write may change: never its id or its owner. */
export type GoogleAccountData = Omit<Prisma.GoogleAccountUncheckedUpdateInput, "googleAccountId" | "userId">;

/** What a write never sets. */
const FIXED = ["googleAccountId", "userId"] as const;

/** The default account comes first: the one marked, else the oldest. */
const DEFAULT_FIRST = [{ isDefault: "desc" }, { dateCreated: "asc" }] satisfies Prisma.GoogleAccountOrderByWithRelationInput[];

/**
 * M74-T9c, one way in for Google accounts (docs/design.md §7, §9): the only code that queries them (the table
 * GoogleAccounts). Every call says whose they are about; key rotation, about every user's (`ANY_OWNER`). An account is
 * reached by its id, by its address (signing in as it again), or as the user's default (the one marked, else the
 * oldest); pipelines reach theirs by slot, bound to it by id (M50-T8). Its refresh token stays sealed here: what opens
 * it is the worker.
 */
export const googleAccounts = {
  /** The owner's Google account by its id (with only the fields asked); or null. */
  async tryGet<A extends GoogleAccountShape = NoArgs>(
    db: Db,
    owner: Owner,
    googleAccountId: string,
    args?: Prisma.SelectSubset<A, GoogleAccountShape>,
  ): Promise<Prisma.GoogleAccountGetPayload<A> | null> {
    const asked = (args ?? {}) as GoogleAccountShape;
    const row = await db.googleAccount.findFirst({ ...asked, where: { googleAccountId, ...ownerWhere(owner) } });
    return row as Prisma.GoogleAccountGetPayload<A> | null;
  },

  /** The user's Google account signed in as this address (lower case); or null. */
  tryByEmail: (db: Db, owner: UserOwner, email: string): Promise<GoogleAccount | null> =>
    db.googleAccount.findUnique({ where: { userId_email: { userId: owner.userId, email } } }),

  /** The user's default Google account (the one marked, else the oldest), with only the fields asked; or null: none. */
  async tryDefault<A extends GoogleAccountShape = NoArgs>(
    db: Db,
    owner: UserOwner,
    args?: Prisma.SelectSubset<A, GoogleAccountShape>,
  ): Promise<Prisma.GoogleAccountGetPayload<A> | null> {
    const asked = (args ?? {}) as GoogleAccountShape;
    const row = await db.googleAccount.findFirst({ ...asked, where: { userId: owner.userId }, orderBy: DEFAULT_FIRST });
    return row as Prisma.GoogleAccountGetPayload<A> | null;
  },

  /** The first of the owner's Google accounts a filter and an order give, with the fields asked; or null. */
  async first<A extends GoogleAccountFirstArgs = NoArgs>(
    db: Db,
    owner: Owner,
    args?: Prisma.SelectSubset<A, GoogleAccountFirstArgs>,
  ): Promise<Prisma.GoogleAccountGetPayload<A> | null> {
    const asked = (args ?? {}) as GoogleAccountFirstArgs;
    const row = await db.googleAccount.findFirst({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
    return row as Prisma.GoogleAccountGetPayload<A> | null;
  },

  /** The owner's Google accounts, with filters, an order, a page and the fields asked. */
  async list<A extends GoogleAccountListArgs = NoArgs>(
    db: Db,
    owner: Owner,
    args?: Prisma.SelectSubset<A, GoogleAccountListArgs>,
  ): Promise<Prisma.GoogleAccountGetPayload<A>[]> {
    const asked = (args ?? {}) as GoogleAccountListArgs;
    const rows = await db.googleAccount.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
    return rows as unknown as Prisma.GoogleAccountGetPayload<A>[];
  },

  /** How many of the owner's Google accounts there are (those the filter asks for). */
  count: (db: Db, owner: Owner, where: Prisma.GoogleAccountWhereInput = {}): Promise<number> =>
    db.googleAccount.count({ where: { AND: [where, ownerWhere(owner)] } }),

  /**
   * A new Google account of the user's, under the id its refresh token was sealed with (the AAD), with the fields
   * asked. An address the user has already is refused (P2002).
   */
  async create<A extends GoogleAccountShape = NoArgs>(
    db: Db,
    owner: UserOwner,
    googleAccountId: string,
    data: NewGoogleAccount,
    args?: Prisma.SelectSubset<A, GoogleAccountShape>,
  ): Promise<Prisma.GoogleAccountGetPayload<A>> {
    const asked = (args ?? {}) as GoogleAccountShape;
    const row = await db.googleAccount.create({ ...asked, data: { ...without(data, FIXED), googleAccountId, userId: owner.userId } });
    return row as Prisma.GoogleAccountGetPayload<A>;
  },

  /** Changes the owner's Google account (by its id), with the fields asked; another user's is not found (P2025). */
  async update<A extends GoogleAccountShape = NoArgs>(
    db: Db,
    owner: Owner,
    googleAccountId: string,
    data: GoogleAccountData,
    args?: Prisma.SelectSubset<A, GoogleAccountShape>,
  ): Promise<Prisma.GoogleAccountGetPayload<A>> {
    const asked = (args ?? {}) as GoogleAccountShape;
    const row = await db.googleAccount.update({ ...asked, where: { googleAccountId, ...ownerWhere(owner) }, data: without(data, FIXED) });
    return row as Prisma.GoogleAccountGetPayload<A>;
  },

  /** None of the user's Google accounts is the default any more (before another is made it). */
  async clearDefault(db: Db, owner: UserOwner): Promise<void> {
    await db.googleAccount.updateMany({ where: { userId: owner.userId }, data: { isDefault: false } });
  },

  /** A call through the owner's Google account (by its id) worked now: its `lastWorkedAt`. Not there: nothing. */
  async markWorked(db: Db, owner: Owner, googleAccountId: string): Promise<void> {
    await db.googleAccount.updateMany({ where: { googleAccountId, ...ownerWhere(owner) }, data: { lastWorkedAt: new Date() } });
  },

  /**
   * Google refused the owner's Google account (by its id): it needs reconnecting, why and since when. Only while it is
   * still CONNECTED: the first refusal's reason and time stay, and a reconnect in between is not undone.
   */
  async markBroken(db: Db, owner: Owner, googleAccountId: string, reason: string): Promise<void> {
    await db.googleAccount.updateMany({
      where: { googleAccountId, ...ownerWhere(owner), status: "CONNECTED" },
      data: { status: "NEEDS_RECONNECT", brokenAt: new Date(), brokenReason: reason },
    });
  },

  /**
   * Changes the owner's Google account (by its id) only if its data key is still `was` (nobody replaced its refresh
   * token since it was read: key rotation); whether it did.
   */
  async updateIf(
    db: Db,
    owner: Owner,
    googleAccountId: string,
    was: Pick<GoogleAccount, "keyVersion" | "wrappedDek">,
    data: GoogleAccountData,
  ): Promise<boolean> {
    const { count } = await db.googleAccount.updateMany({
      where: { googleAccountId, ...ownerWhere(owner), keyVersion: was.keyVersion, wrappedDek: { equals: was.wrappedDek } },
      data: without(data, FIXED),
    });
    return count === 1;
  },

  /**
   * Deletes the owner's Google account (by its id): its bindings go with it, topic sources lose it. How many it deleted
   * (none: not there, or another user's). Not awaited here: it can go in a batch transaction.
   */
  delete: (db: Db, owner: Owner, googleAccountId: string): Prisma.PrismaPromise<Prisma.BatchPayload> =>
    db.googleAccount.deleteMany({ where: { googleAccountId, ...ownerWhere(owner) } }),
};
