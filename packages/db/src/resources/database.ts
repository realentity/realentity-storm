import { type Db } from "./resolver";

/**
 * M79-T1: the newest migration in prisma/migrations: the self-check tells a database that hasn't had it (migrate didn't
 * run) or has one newer (an older Storm on a newer database). A test fails when a new migration isn't named here.
 */
export const NEWEST_MIGRATION = "20261230000000_m81_access_tokens";

/** A migration as the database recorded it (prisma's `_prisma_migrations`). */
export interface AppliedMigration {
  name: string;
  /** Null while it runs, or when it failed. */
  finishedAt: Date | null;
  rolledBackAt: Date | null;
}

/**
 * M74-T9d, one way in (docs/design.md §9): the database's own plumbing, the raw SQL that reads no resource. Whether it
 * answers (the health check), the locks of a transaction that are no row's (advisory locks, by a key; app-lock.ts),
 * how long a lock is waited for, a notification on a channel (pg_notify: the events, @realentity/storm-queue), and
 * (M79) its clock and the migrations it recorded, for the self-check.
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

  /** M79-T1: the database's clock. */
  async now(db: Db): Promise<Date> {
    const [row] = await db.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
    return row.now;
  },

  /** M79-T1: the migrations the database recorded, in the order they ran; none when it has none (migrate never ran). */
  async migrations(db: Db): Promise<AppliedMigration[]> {
    const [table] = await db.$queryRaw<{ found: boolean }[]>`SELECT to_regclass('"_prisma_migrations"') IS NOT NULL AS found`;
    if (!table.found) return [];
    const rows = await db.$queryRaw<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }[]>`
      SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations" ORDER BY started_at, migration_name`;
    return rows.map((row) => ({ name: row.migration_name, finishedAt: row.finished_at, rolledBackAt: row.rolled_back_at }));
  },
};
