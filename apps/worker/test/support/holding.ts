import { type Prisma, type PrismaClient } from "@realentity/storm-db";

/** A transaction that has done `work` and stays open until it is let go of: what another save is in the middle of. */
export async function holding(client: PrismaClient, work: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<{ letGo: () => Promise<void> }> {
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  let transaction!: Promise<void>;
  await new Promise<void>((resolve, reject) => {
    transaction = client.$transaction(
      async (tx) => {
        await work(tx);
        resolve();
        await ended;
      },
      { timeout: 30_000 },
    );
    transaction.catch(reject);
  });
  return {
    letGo: () => {
      end();
      return transaction;
    },
  };
}

/** Until `count` others wait for a lock in this database. */
export async function waiting(client: PrismaClient, count = 1): Promise<void> {
  for (let tries = 0; tries < 200; tries++) {
    const [row] = await client.$queryRaw<{ n: number }[]>`
      SELECT count(DISTINCT l.pid)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()`;
    if (row.n >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Fewer than ${count} wait for a lock`);
}
