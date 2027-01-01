import { type Prisma } from "../generated/prisma/client";
import { type Db, type UserOwner } from "./resolver";

/** A grant as it is written: an App and one type of it, its rights; or the App itself (null), run only. */
export interface AccessGrantData {
  appId: string;
  typeId: string | null;
  read: boolean;
  write: boolean;
  changeMine: boolean;
  run: boolean;
}

/** A token with its grants, and the names people read (the App's, the type's title). */
const WITH_GRANTS = {
  grants: {
    select: {
      appId: true,
      typeId: true,
      read: true,
      write: true,
      changeMine: true,
      run: true,
      app: { select: { name: true } },
      type: { select: { title: true } },
    },
    orderBy: [{ appId: "asc" }, { typeId: "asc" }],
  },
} satisfies Prisma.AccessTokenInclude;

export type AccessTokenWithGrants = Prisma.AccessTokenGetPayload<{ include: typeof WITH_GRANTS }>;

/** What the guard needs of a token found by its hash: never its hash again, and its grants without names. */
const FOR_GUARD = {
  accessTokenId: true,
  userId: true,
  name: true,
  prefix: true,
  expiresAt: true,
  revokedAt: true,
  lastUsedAt: true,
  design: true,
  grants: { select: { appId: true, typeId: true, read: true, write: true, changeMine: true, run: true } },
} satisfies Prisma.AccessTokenSelect;

export type AccessTokenForGuard = Prisma.AccessTokenGetPayload<{ select: typeof FOR_GUARD }>;

/** An entry of the access log as it is written. */
export interface AccessLogData extends AccessRefusalData {
  userId: string;
  accessTokenId: string;
}

/** A refused attempt no token is known for, as it is written. */
export interface AccessRefusalData {
  method: string;
  route: string;
  status: number;
  address: string | null;
}

/**
 * M81, one way in for access tokens (notes: public API): the only code that queries AccessTokens, AccessGrants,
 * AccessLog and AccessRefusals. Every call says whose tokens it is about, but one: the guard finds a token by its hash, as a session is
 * found by its cookie's, without knowing whose it is (the token says it). A token's value is never stored, only its
 * SHA-256.
 */
export const accessTokens = {
  /** The user's tokens, newest first, with their grants. */
  list: (db: Db, owner: UserOwner): Promise<AccessTokenWithGrants[]> =>
    db.accessToken.findMany({ where: { userId: owner.userId }, include: WITH_GRANTS, orderBy: { dateCreated: "desc" } }),

  /** The user's token by its id, with its grants; or null (not there, or another user's). */
  tryGet: (db: Db, owner: UserOwner, accessTokenId: string): Promise<AccessTokenWithGrants | null> =>
    db.accessToken.findFirst({ where: { accessTokenId, userId: owner.userId }, include: WITH_GRANTS }),

  /** How many tokens the user has. */
  count: (db: Db, owner: UserOwner): Promise<number> => db.accessToken.count({ where: { userId: owner.userId } }),

  /** A token by its hash, whoever's it is: what the guard lets a call in by. Null: none. */
  byHash: (db: Db, tokenHash: string): Promise<AccessTokenForGuard | null> =>
    db.accessToken.findUnique({ where: { tokenHash }, select: FOR_GUARD }),

  /** A new token of the user's with its grants. A name the user has already is refused (P2002). */
  create: (
    db: Prisma.TransactionClient | Db,
    owner: UserOwner,
    data: { name: string; tokenHash: string; prefix: string; expiresAt: Date | null; design: boolean; grants: AccessGrantData[] },
  ): Promise<AccessTokenWithGrants> =>
    db.accessToken.create({
      data: {
        userId: owner.userId,
        name: data.name,
        tokenHash: data.tokenHash,
        prefix: data.prefix,
        expiresAt: data.expiresAt,
        design: data.design,
        grants: { create: data.grants },
      },
      include: WITH_GRANTS,
    }),

  /**
   * Changes the user's token (by its id): its name, its expiry, Design, and its grants, all replaced when given. Not there or
   * another user's: P2025.
   */
  async update(
    db: Prisma.TransactionClient,
    owner: UserOwner,
    accessTokenId: string,
    data: { name?: string; expiresAt?: Date | null; design?: boolean; grants?: AccessGrantData[] },
  ): Promise<AccessTokenWithGrants> {
    const { count } = await db.accessToken.updateMany({
      where: { accessTokenId, userId: owner.userId },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.expiresAt !== undefined ? { expiresAt: data.expiresAt } : {}),
        ...(data.design !== undefined ? { design: data.design } : {}),
      },
    });
    if (count !== 1) throw Object.assign(new Error("No access token"), { code: "P2025" });
    if (data.grants) {
      await db.accessGrant.deleteMany({ where: { accessTokenId } });
      await db.accessGrant.createMany({ data: data.grants.map((grant) => ({ ...grant, accessTokenId })) });
    }
    return db.accessToken.findFirstOrThrow({ where: { accessTokenId, userId: owner.userId }, include: WITH_GRANTS });
  },

  /** Revokes the user's token (by its id), if it isn't already; whether it was the user's. */
  async revoke(db: Db, owner: UserOwner, accessTokenId: string): Promise<boolean> {
    const { count } = await db.accessToken.updateMany({ where: { accessTokenId, userId: owner.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (count === 1) return true;
    return (await db.accessToken.count({ where: { accessTokenId, userId: owner.userId } })) === 1;
  },

  /** Deletes the user's token (by its id), its grants and its access log; how many (none: not there, or another user's). */
  delete: (db: Db, owner: UserOwner, accessTokenId: string): Prisma.PrismaPromise<Prisma.BatchPayload> =>
    db.accessToken.deleteMany({ where: { accessTokenId, userId: owner.userId } }),

  /** The token was used now (by its id, from the guard, which found it by its hash). */
  async markUsed(db: Db, accessTokenId: string, at: Date): Promise<void> {
    await db.accessToken.updateMany({ where: { accessTokenId }, data: { lastUsedAt: at } });
  },

  /** M81: entries of the access log. */
  log: {
    async add(db: Db, entries: AccessLogData[]): Promise<void> {
      if (entries.length > 0) await db.accessLogEntry.createMany({ data: entries });
    },

    /** The user's token's last entries (by its id), newest first. */
    list: (db: Db, owner: UserOwner, accessTokenId: string, take: number) =>
      db.accessLogEntry.findMany({
        where: { accessTokenId, userId: owner.userId },
        orderBy: { at: "desc" },
        take,
        select: { at: true, method: true, route: true, status: true, address: true },
      }),

    /** Entries older than `before`, deleted; how many. */
    async prune(db: Db, before: Date): Promise<number> {
      const { count } = await db.accessLogEntry.deleteMany({ where: { at: { lt: before } } });
      return count;
    },
  },

  /** M81: refused attempts no token is known for: no user's (whose they were is unknown). */
  refusals: {
    async add(db: Db, refusal: AccessRefusalData): Promise<void> {
      await db.accessRefusal.create({ data: refusal });
    },

    /** Those since a time, newest first. */
    since: (db: Db, since: Date, take: number) =>
      db.accessRefusal.findMany({ where: { at: { gte: since } }, orderBy: { at: "desc" }, take, select: { at: true, method: true, route: true, status: true, address: true } }),

    async prune(db: Db, before: Date): Promise<number> {
      const { count } = await db.accessRefusal.deleteMany({ where: { at: { lt: before } } });
      return count;
    },
  },
};
