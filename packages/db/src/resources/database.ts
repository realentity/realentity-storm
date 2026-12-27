import { type Db } from "./resolver";

/**
 * M74-T9d, one way in (docs/design.md §9): the database's own plumbing, the raw SQL that reads no resource. Whether it
 * answers (the health check), the locks of a transaction that are no row's (advisory locks, by a key; app-lock.ts),
 * how long a lock is waited for, and a notification on a channel (pg_notify: the events, @realentity/storm-queue).
 */
export const database = {
  /** Whether the database answers: throws if it doesn't. */
  async ping(db: Db): Promise<void> {
    await db.$queryRaw`SELECT 1`;
  },

  /** In a transaction: a lock it waits for gives up after `waitMs` (lock_timeout, PostgreSQL's 55P03), until it ends. */
  async waitAtMost(db: Db, waitMs: number): Promise<void> {
    await db.$executeRaw`SELECT set_config('lock_timeout', ${`${waitMs}ms`}, true)`;
  },

  /** In a transaction: the key to itself (an advisory lock), until it ends; waits while another holds it, alone or shared. */
  async lockAlone(db: Db, key: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  },

  /** In a transaction: the key shared (an advisory lock), until it ends; waits only while another holds it alone. */
  async lockShared(db: Db, key: string): Promise<void> {
    await db.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
  },

  /** A notification on a channel (pg_notify): whoever listens on it gets the payload, once the transaction (if any) ends. */
  async notify(db: Db, channel: string, payload: string): Promise<void> {
    await db.$executeRaw`SELECT pg_notify(${channel}, ${payload})`;
  },
};
