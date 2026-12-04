import { createPrismaConnection, Prisma, type PrismaClient, type PrismaConnection } from "@realentity/storm-db";
import { ConflictException, Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import { type ServerEnv } from "@realentity/storm-shared";
import { AsyncLocalStorage } from "node:async_hooks";
import { SERVER_ENV } from "../config/server-env";

interface Scope {
  client: PrismaClient;
  beforeCommit: Map<string, () => Promise<void>>;
  afterCommit: (() => Promise<void>)[];
}

/** A transaction as a client: a `$transaction` of the services called inside it joins it. */
function joined(tx: Prisma.TransactionClient): PrismaClient {
  const client: PrismaClient = new Proxy(tx, {
    get: (target, key, receiver) =>
      key === "$transaction"
        ? (work: unknown) => (typeof work === "function" ? (work as (c: PrismaClient) => unknown)(client) : Promise.all(work as Promise<unknown>[]))
        : (Reflect.get(target, key, receiver) as unknown),
  }) as PrismaClient;
  return client;
}

/** PostgreSQL's deadlock_detected (40P01): Prisma has a code of its own for it, but not always for a raw statement. */
function isDeadlock(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") return true;
  return error instanceof Error && /40P01|deadlock detected/.test(error.message);
}

/** One Prisma client (and pg pool) per process. */
@Injectable()
export class PrismaService implements OnModuleDestroy {
  private readonly connection: PrismaConnection;
  private readonly scope = new AsyncLocalStorage<Scope>();

  constructor(@Inject(SERVER_ENV) env: ServerEnv) {
    this.connection = createPrismaConnection({ connectionString: env.DATABASE_URL });
  }

  get client(): PrismaClient {
    return this.scope.getStore()?.client ?? this.connection.client;
  }

  /**
   * Several services' saves as one: everything `work` does through `client` is kept, or none of it; none after
   * `limitMs`. One inside another joins it: the outer one's limit counts. One that PostgreSQL stops because it and
   * another wait for each other kept nothing: to be tried again.
   */
  async transaction<T>(work: () => Promise<T>, limitMs = 60_000): Promise<T> {
    if (this.scope.getStore()) return work();
    const beforeCommit: Scope["beforeCommit"] = new Map();
    const afterCommit: Scope["afterCommit"] = [];
    const whole = async () => {
      const result = await work();
      for (const task of beforeCommit.values()) await task();
      return result;
    };
    const result = await this.connection.client
      .$transaction((tx) => this.scope.run({ client: joined(tx), beforeCommit, afterCommit }, whole), { maxWait: 10_000, timeout: limitMs })
      .catch((error: unknown) => {
        throw isDeadlock(error) ? new ConflictException("Something else was being saved at the same time. Nothing was saved: try again") : error;
      });
    for (const task of afterCommit) await task();
    return result;
  }

  /**
   * In a transaction: once all of it is done, the last thing in it (one that fails undoes it all). Once for each
   * `key`, however often it is asked for: whether this was the first time.
   */
  beforeCommit(key: string, task: () => Promise<void>): boolean {
    const scope = this.scope.getStore();
    if (!scope) throw new Error("beforeCommit needs a transaction");
    if (scope.beforeCommit.has(key)) return false;
    scope.beforeCommit.set(key, task);
    return true;
  }

  /** What others act on (the worker's schedules, Telegram's commands) waits until a transaction's saves can be seen. */
  async afterCommit(task: () => Promise<void>): Promise<void> {
    const scope = this.scope.getStore();
    if (scope) scope.afterCommit.push(task);
    else await task();
  }

  async onModuleDestroy(): Promise<void> {
    await this.connection.close();
  }
}
