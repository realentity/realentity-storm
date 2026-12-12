import {
  acronymFromTitle,
  acronymTakenProblem,
  freeAcronym,
  StormLookupError,
  type StormIdentity,
  type StormKind,
  type StormLookup,
  type StormSignature,
} from "@realentity/storm-shared";
import { Prisma, type PrismaClient } from "../generated/prisma/client";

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

/** A user's resources. */
export interface UserOwner {
  userId: string;
}

/**
 * M74-T2b: whoever's it is. Only for the worker, about what Storm itself scheduled or started (a job, a scheduled
 * start, a run): the id came from Storm, never from a request.
 */
export interface AnyOwner {
  anyUser: true;
}

/** Whose resources a call is about. */
export type Owner = UserOwner | AnyOwner;

export const ANY_OWNER: AnyOwner = { anyUser: true };

/** The rows of the owner's (a `userId` condition), or of anyone's. */
export function ownerWhere(owner: Owner): { userId?: string } {
  return "userId" in owner ? { userId: owner.userId } : {};
}

/**
 * M74-T9d: the same in raw SQL, after a WHERE's other conditions: `AND <column> = the user`, or nothing for anyone's.
 * The column is the table's `userId`, named with its alias where the query has one (`p."userId"`).
 */
export function ownerAnd(owner: Owner, column: Prisma.Sql = Prisma.sql`"userId"`): Prisma.Sql {
  return "userId" in owner ? Prisma.sql`AND ${column} = ${owner.userId}::uuid` : Prisma.empty;
}

/** pgvector's text form of a vector, `[0.1,0.2,…]`, to cast with `::vector`. */
export function vectorText(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

/** Whether a scope that names a user is the owner's. */
export function ownsScope(owner: Owner, scope: object): boolean {
  return !("userId" in owner) || !("userId" in scope) || scope.userId === owner.userId;
}

/** A part that is no resource of its own (a version), by its id: not there, or not the owner's. */
export class StormNotFoundError extends Error {
  constructor(what: string) {
    super(`No ${what}`);
    this.name = "StormNotFoundError";
  }
}

/**
 * M74-T5c: a type, field or state a pipeline's version holds by id was removed and made again since it was saved: what
 * the version names is not that one any more. Saving the pipeline again takes the ones there are now.
 */
export class StormRemadeError extends Error {
  constructor(which: string) {
    super(`${which} was removed and made again after this version of the pipeline was saved: save the pipeline again`);
    this.name = "StormRemadeError";
  }
}

/** M74-T2c1: an acronym a text asks for that is taken in its scope (or not an acronym). */
export class StormAcronymTakenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StormAcronymTakenError";
  }
}

/** M77: what Storm's own Apps refuse (deleted, renamed, edited): theirs are Storm's code, not an App text. */
export class StormSystemAppError extends Error {
  constructor(title: string, refused: string) {
    super(`"${title}" is one of Storm's own Apps: it can't be ${refused}`);
    this.name = "StormSystemAppError";
  }
}

/** The acronym a new resource gets: the one its text asks for, if free (else `StormAcronymTakenError`), or one made free from its title. */
export function chosenAcronym(wanted: string | undefined, title: string, fallback: string, taken: ReadonlySet<string>): string {
  if (wanted === undefined) return freeAcronym(acronymFromTitle(title) ?? fallback, taken);
  const problem = acronymTakenProblem(wanted, taken);
  if (problem) throw new StormAcronymTakenError(problem);
  return wanted;
}

/** None found: a lookup that nothing answers, or a part that isn't there. */
export function isNotFound(error: unknown): boolean {
  return (error instanceof StormLookupError && error.found === "none") || error instanceof StormNotFoundError;
}

/** `tryGet` and `tryFind`: none is null; several still throws. */
export async function orNull<T>(found: Promise<T>): Promise<T | null> {
  try {
    return await found;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** The data without the fields a write never changes (the id, the owner, the acronym). */
export function without<T extends object, K extends string>(data: T, keys: readonly K[]): Omit<T, K> {
  const rest = { ...data } as Record<string, unknown>;
  for (const key of keys) delete rest[key];
  return rest as Omit<T, K>;
}

/** What every resolver can do; each adds its lists and writes, all by signature or within a scope. */
export interface StormResolver<K extends StormKind, T extends StormIdentity> {
  readonly kind: K;
  get(db: Db, owner: Owner, signature: StormSignature<K>): Promise<T>;
  find(db: Db, owner: Owner, lookup: StormLookup<K>): Promise<T>;
}

/** A read that asks for nothing besides the row. */
export type NoArgs = { select?: never; include?: never };
