/** What runs a statement: a pg Pool, for one. */
interface Queryable {
  query(statement: string): Promise<{ rows: unknown[] }>;
}

/**
 * M73-T5: a database a test made, dropped once nothing is connected to it any more (at most `waitMs`). A pool's end()
 * can come back before its sockets have closed: a FORCE drop then terminates one still closing, and its error reaches
 * a client nothing listens to, failing the suite.
 */
export async function dropTestDatabase(server: Queryable, name: string, waitMs = 10_000): Promise<void> {
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    const { rows } = await server.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = '${name}'`);
    if ((rows[0] as { n: number }).n === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await server.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
}
