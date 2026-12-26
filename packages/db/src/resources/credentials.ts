import { type Credential, type Prisma } from "../generated/prisma/client";
import { ownerWhere, without, type Db, type NoArgs, type Owner, type UserOwner } from "./resolver";

/** What a read may ask for besides the row: some of its fields (the api reads its metadata only, never the sealed parts). */
export type CredentialShape = { select?: Prisma.CredentialSelect | null };

/** A list: in the owner's credentials, with filters, an order, a page and the fields asked. */
export type CredentialListArgs = Pick<Prisma.CredentialFindManyArgs, "where" | "select" | "orderBy" | "take">;

/** What a new credential holds: never its id (the caller's, sealed into its value as the AAD) or its owner. */
export type NewCredential = Omit<Prisma.CredentialUncheckedCreateInput, "credentialId" | "userId">;

/** What a write may change: never its id or its owner. */
export type CredentialData = Omit<Prisma.CredentialUncheckedUpdateInput, "credentialId" | "userId">;

/** What a write never sets. */
const FIXED = ["credentialId", "userId"] as const;

/**
 * M74-T9a, one way in for credentials (docs/design.md §7, §9): the only code that queries them (the table
 * Credentials). Every call says whose they are about; the worker's checks and key rotation, about every user's
 * (`ANY_OWNER`). A credential is reached by its id or, within the user's, by its name (Storm's own: a site's browser
 * session); pipelines reach theirs by slot, bound to it by id (M50). Its value stays sealed here: what opens it is the
 * worker's vault.
 */
export const credentials = {
  /** The owner's credential by its id (with only the fields asked); or null. */
  async tryGet<A extends CredentialShape = NoArgs>(
    db: Db,
    owner: Owner,
    credentialId: string,
    args?: Prisma.SelectSubset<A, CredentialShape>,
  ): Promise<Prisma.CredentialGetPayload<A> | null> {
    const asked = (args ?? {}) as CredentialShape;
    const row = await db.credential.findFirst({ ...asked, where: { credentialId, ...ownerWhere(owner) } });
    return row as Prisma.CredentialGetPayload<A> | null;
  },

  /** The user's credential of this name (Storm's own, a site's session: never a pipeline's, M50); or null. */
  byName: (db: Db, owner: UserOwner, name: string): Promise<Credential | null> =>
    db.credential.findUnique({ where: { userId_name: { userId: owner.userId, name } } }),

  /** The owner's credentials, with filters, an order, a page and the fields asked. */
  async list<A extends CredentialListArgs = NoArgs>(
    db: Db,
    owner: Owner,
    args?: Prisma.SelectSubset<A, CredentialListArgs>,
  ): Promise<Prisma.CredentialGetPayload<A>[]> {
    const asked = (args ?? {}) as CredentialListArgs;
    const rows = await db.credential.findMany({ ...asked, where: { AND: [asked.where ?? {}, ownerWhere(owner)] } });
    return rows as unknown as Prisma.CredentialGetPayload<A>[];
  },

  /**
   * A new credential of the user's, under the id its value was sealed with (the AAD), with the fields asked. A name
   * the user has already is refused (P2002).
   */
  async create<A extends CredentialShape = NoArgs>(
    db: Db,
    owner: UserOwner,
    credentialId: string,
    data: NewCredential,
    args?: Prisma.SelectSubset<A, CredentialShape>,
  ): Promise<Prisma.CredentialGetPayload<A>> {
    const asked = (args ?? {}) as CredentialShape;
    const row = await db.credential.create({ ...asked, data: { ...without(data, FIXED), credentialId, userId: owner.userId } });
    return row as Prisma.CredentialGetPayload<A>;
  },

  /** Changes the owner's credential (by its id), with the fields asked; another user's is not found (P2025). */
  async update<A extends CredentialShape = NoArgs>(
    db: Db,
    owner: Owner,
    credentialId: string,
    data: CredentialData,
    args?: Prisma.SelectSubset<A, CredentialShape>,
  ): Promise<Prisma.CredentialGetPayload<A>> {
    const asked = (args ?? {}) as CredentialShape;
    const row = await db.credential.update({ ...asked, where: { credentialId, ...ownerWhere(owner) }, data: without(data, FIXED) });
    return row as Prisma.CredentialGetPayload<A>;
  },

  /** The owner's credential (by its id) was used now: its `lastUsedAt`. */
  async markUsed(db: Db, owner: Owner, credentialId: string): Promise<void> {
    await db.credential.update({ where: { credentialId, ...ownerWhere(owner) }, data: { lastUsedAt: new Date() } });
  },

  /**
   * Changes the owner's credential (by its id) only if its data key is still `was` (nobody replaced its value since it
   * was read: key rotation); whether it did.
   */
  async updateIf(
    db: Db,
    owner: Owner,
    credentialId: string,
    was: Pick<Credential, "keyVersion" | "wrappedDek">,
    data: CredentialData,
  ): Promise<boolean> {
    const { count } = await db.credential.updateMany({
      where: { credentialId, ...ownerWhere(owner), keyVersion: was.keyVersion, wrappedDek: { equals: was.wrappedDek } },
      data: without(data, FIXED),
    });
    return count === 1;
  },

  /**
   * Deletes the owner's credential (by its id): its bindings go with it, topic sources lose it. How many it deleted (none:
   * not there, or another user's). Not awaited here: it can go in a batch transaction.
   */
  delete: (db: Db, owner: Owner, credentialId: string): Prisma.PrismaPromise<Prisma.BatchPayload> =>
    db.credential.deleteMany({ where: { credentialId, ...ownerWhere(owner) } }),
};
