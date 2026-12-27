import { type EmailAccount, type Prisma } from "../generated/prisma/client";
import { ownerWhere, without, type Db, type NoArgs, type Owner, type UserOwner } from "./resolver";

/** What a read may ask for besides the row: some of its fields (the api reads its settings only, never the sealed password). */
export type EmailAccountShape = { select?: Prisma.EmailAccountSelect | null };

/** A list: in the owner's email accounts, with filters, an order, a page and the fields asked. */
export type EmailAccountListArgs = Pick<Prisma.EmailAccountFindManyArgs, "where" | "select" | "orderBy" | "take">;

/** What a new email account holds: never its id (the caller's, sealed into its password as the AAD) or its owner. */
export type NewEmailAccount = Omit<Prisma.EmailAccountUncheckedCreateInput, "emailAccountId" | "userId">;

/** What a write may change: never its id or its owner. */
export type EmailAccountData = Omit<Prisma.EmailAccountUncheckedUpdateInput, "emailAccountId" | "userId">;

/** What a write never sets. */
const FIXED = ["emailAccountId", "userId"] as const;

/** The default account comes first: the one marked, else the oldest. */
const DEFAULT_FIRST = [{ isDefault: "desc" }, { dateCreated: "asc" }] satisfies Prisma.EmailAccountOrderByWithRelationInput[];

/**
 * M74-T9b, one way in for email accounts (docs/design.md §7, §9): the only code that queries them (the table
 * EmailAccounts). Every call says whose they are about; the worker's checks and key rotation, about every user's
 * (`ANY_OWNER`). An account is reached by its id, or as the user's default (the one marked, else the oldest); pipelines
 * reach theirs by slot, bound to it by id (M50). Its password stays sealed here: what opens it is the worker.
 */
export const emailAccounts = {
  /** The owner's email account by its id (with only the fields asked); or null. */
  async tryGet<A extends EmailAccountShape = NoArgs>(
    db: Db,
    owner: Owner,
    emailAccountId: string,
    args?: Prisma.SelectSubset<A, EmailAccountShape>,
  ): Promise<Prisma.EmailAccountGetPayload<A> | null> {
    const asked = (args ?? {}) as EmailAccountShape;
    const row = await db.emailAccount.findFirst({ ...asked, where: { emailAccountId, ...ownerWhere(owner) } });
    return row as Prisma.EmailAccountGetPayload<A> | null;
  },

  /** The user's default email account (the one marked, else the oldest), with only the fields asked; or null: none. */
  async tryDefault<A extends EmailAccountShape = NoArgs>(
    db: Db,
    owner: UserOwner,
    args?: Prisma.SelectSubset<A, EmailAccountShape>,
  ): Promise<Prisma.EmailAccountGetPayload<A> | null> {
    const asked = (args ?? {}) as EmailAccountShape;
    const row = await db.emailAccount.findFirst({ ...asked, where: { userId: owner.userId }, orderBy: DEFAULT_FIRST });
    return row as Prisma.EmailAccountGetPayload<A> | null;
  },

  /** The owner's email accounts, with filters, an order, a page and the fields asked. */
  async list<A extends EmailAccountListArgs = NoArgs>(
    db: Db,
    owner: Owner,
    args?: Prisma.SelectSubset<A, EmailAccountListArgs>,
  ): Promise<Prisma.EmailAccountGetPayload<A>[]> {
    const asked = (args ?? {}) as EmailAccountListArgs;
    const rows = await db.emailAccount.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
    return rows as unknown as Prisma.EmailAccountGetPayload<A>[];
  },

  /** How many of the owner's email accounts there are (those the filter asks for). */
  count: (db: Db, owner: Owner, where: Prisma.EmailAccountWhereInput = {}): Promise<number> =>
    db.emailAccount.count({ where: { AND: [where, ownerWhere(owner)] } }),

  /**
   * A new email account of the user's, under the id its password was sealed with (the AAD), with the fields asked. An
   * address the user has already is refused (P2002).
   */
  async create<A extends EmailAccountShape = NoArgs>(
    db: Db,
    owner: UserOwner,
    emailAccountId: string,
    data: NewEmailAccount,
    args?: Prisma.SelectSubset<A, EmailAccountShape>,
  ): Promise<Prisma.EmailAccountGetPayload<A>> {
    const asked = (args ?? {}) as EmailAccountShape;
    const row = await db.emailAccount.create({ ...asked, data: { ...without(data, FIXED), emailAccountId, userId: owner.userId } });
    return row as Prisma.EmailAccountGetPayload<A>;
  },

  /** Changes the owner's email account (by its id), with the fields asked; another user's is not found (P2025). */
  async update<A extends EmailAccountShape = NoArgs>(
    db: Db,
    owner: Owner,
    emailAccountId: string,
    data: EmailAccountData,
    args?: Prisma.SelectSubset<A, EmailAccountShape>,
  ): Promise<Prisma.EmailAccountGetPayload<A>> {
    const asked = (args ?? {}) as EmailAccountShape;
    const row = await db.emailAccount.update({ ...asked, where: { emailAccountId, ...ownerWhere(owner) }, data: without(data, FIXED) });
    return row as Prisma.EmailAccountGetPayload<A>;
  },

  /** None of the user's email accounts is the default any more (before another is made it). */
  async clearDefault(db: Db, owner: UserOwner): Promise<void> {
    await db.emailAccount.updateMany({ where: { userId: owner.userId }, data: { isDefault: false } });
  },

  /** The owner's email account (by its id) was used now: its `lastUsedAt`. */
  async markUsed(db: Db, owner: Owner, emailAccountId: string): Promise<void> {
    await db.emailAccount.update({ where: { emailAccountId, ...ownerWhere(owner) }, data: { lastUsedAt: new Date() } });
  },

  /**
   * Changes the owner's email account (by its id) only if its data key is still `was` (nobody replaced its password
   * since it was read: key rotation); whether it did.
   */
  async updateIf(
    db: Db,
    owner: Owner,
    emailAccountId: string,
    was: Pick<EmailAccount, "keyVersion" | "wrappedDek">,
    data: EmailAccountData,
  ): Promise<boolean> {
    const { count } = await db.emailAccount.updateMany({
      where: { emailAccountId, ...ownerWhere(owner), keyVersion: was.keyVersion, wrappedDek: { equals: was.wrappedDek } },
      data: without(data, FIXED),
    });
    return count === 1;
  },

  /**
   * Deletes the owner's email account (by its id): its bindings go with it, topic sources lose it. How many it deleted
   * (none: not there, or another user's). Not awaited here: it can go in a batch transaction.
   */
  delete: (db: Db, owner: Owner, emailAccountId: string): Prisma.PrismaPromise<Prisma.BatchPayload> =>
    db.emailAccount.deleteMany({ where: { emailAccountId, ...ownerWhere(owner) } }),
};
