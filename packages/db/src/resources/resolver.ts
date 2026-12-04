import { type StormIdentity, type StormKind, type StormLookup, type StormSignature } from "@realentity/storm-shared";
import { type Prisma, type PrismaClient } from "../generated/prisma/client";

/**
 * M74-T1b, one way in (notes: everything by id §6b). Each kind of Storm resource has one resolver here, the only code
 * that queries its tables (the ESLint rule `storm/one-way-in` refuses it anywhere else). Each M74 task moves a kind
 * behind its resolver and takes its files out of the rule's allowance.
 *
 * A resolver:
 * - **gets** exactly one by a `StormSignature` (its id, or its acronym in its scope), or throws;
 * - **finds** one by a `StormLookup` (a signature, or a title that exactly one answers: `resolveIn`), or throws;
 * - **lists** within a scope only (an App's items, the user's pipelines), with filters;
 * - **writes** by signature only, resolved to the id first: never by a title or another field that can change.
 *
 * Every call says whose resources it is about (`Owner`): an id of another user's is none. Transactions pass their
 * client. A signature is also a cache key (later): an acronym's id never changes while its resource exists.
 */

/** A client, or a transaction's. */
export type Db = PrismaClient | Prisma.TransactionClient;

/** Whose resources a call is about. */
export interface Owner {
  userId: string;
}

/** What every resolver can do; each adds its lists and writes, all by signature or within a scope. */
export interface StormResolver<K extends StormKind, T extends StormIdentity> {
  readonly kind: K;
  get(db: Db, owner: Owner, signature: StormSignature<K>): Promise<T>;
  find(db: Db, owner: Owner, lookup: StormLookup<K>): Promise<T>;
}
