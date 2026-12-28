import { credSlotOf, ReadFailure, type ReadFailureCause } from "@realentity/storm-shared";
import { Client, TypeOverrides, type FieldDef, type QueryConfig } from "pg";
import { reported, usingSlots } from "../runner/outside-requests";
import { type StepContext, type StepExecutor } from "../runner/step-executor";
import { type CredentialVault } from "../secrets/credential-vault";

type Item = Record<string, unknown>;

interface QueryInput {
  connection: string;
  sql: string;
  params: (string | number | boolean | null)[];
  maxRows: number;
  timeoutSeconds: number;
}

/** A connector to PostgreSQL: tests replace it to count connections. */
export type Connect = (connectionString: string, timeoutMs: number) => Client;

/** bigint (counts) as a number while it is exact; every other type as pg gives it. */
const TYPES = new TypeOverrides();
TYPES.setTypeParser(20, (value: string) => (Number.isSafeInteger(Number(value)) ? Number(value) : value));

const connect: Connect = (connectionString, timeoutMs) =>
  new Client({ connectionString: readOnly(connectionString), connectionTimeoutMillis: timeoutMs, application_name: "storm db.query", types: TYPES });

/**
 * Read-only from the first statement, whatever the role may do. Added to the URL's own `options` (a search_path, say):
 * pg lets the URL's settings override the client's, so an `options` in the URL would otherwise drop it.
 */
export function readOnly(connectionString: string): string {
  const url = new URL(connectionString);
  url.searchParams.set("options", [url.searchParams.get("options"), "-c default_transaction_read_only=on"].filter(Boolean).join(" "));
  return url.href;
}

/**
 * db.query (M29-T7): one read of a PostgreSQL database through a DATABASE credential (its connection URL, opened by the
 * vault only when its host is one the credential allows). The query runs as a subquery (`SELECT * FROM (<sql>)`), so
 * only something that reads fits; through the extended protocol, so it is one statement; in a READ ONLY transaction
 * that is always rolled back, with a statement timeout; and at most maxRows rows come back. A dry run reads too.
 */
export class DbQueryStep implements StepExecutor {
  readonly type = "db.query";

  constructor(
    private readonly vault?: CredentialVault,
    private readonly open: Connect = connect,
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { connection, sql, params, maxRows, timeoutSeconds } = input as unknown as QueryInput;
    const slot = credSlotOf(connection);
    if (!slot) throw new Error("db.query: `connection` is a database credential, {{cred:slot}}");
    if (!this.vault) throw new Error(`db.query can't use credentials here ("${slot}")`);
    const { secret } = await this.vault.revealConnection(context, slot);
    // The connection string, and its password on its own (a server may say either).
    const password = passwordOf(secret);
    const mask = (text: string) => [secret, ...(password.length >= 4 ? [password] : [])].reduce((m, s) => m.split(s).join("•••"), text);

    // M75-T4: one outside request in the log: the server and the database, never who or with what password.
    const to = { connection: databaseOf(secret), method: "QUERY", path: "", using: usingSlots(context, [slot]) };
    return reported(context, to, () => this.query(secret, mask, slot, { sql, params, maxRows, timeoutSeconds }));
  }

  private async query(secret: string, mask: (text: string) => string, slot: string, { sql, params, maxRows, timeoutSeconds }: Omit<QueryInput, "connection">): Promise<unknown> {
    const timeout = timeoutSeconds * 1000;
    const client = this.open(secret, timeout);
    // A server that goes away mid-query emits an error on the client; the query's own rejection reports it.
    client.on("error", () => undefined);
    // M75-T3: what fails before the query runs is the connection's (the credential's when the server refuses it).
    let connected = false;
    try {
      await client.connect();
      connected = true;
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${timeout}`);
      const body = sql.trim().replace(/;+\s*$/, "");
      // queryMode "extended": one statement even without parameters (the simple protocol would run "…; DROP TABLE x"
      // as two). pg supports it; its types don't list it yet.
      const query: QueryConfig & { queryMode: "extended" } = {
        text: `SELECT * FROM (\n${body}\n) AS storm_query LIMIT ${maxRows + 1}`,
        values: params,
        queryMode: "extended",
      };
      const result = await client.query<Item>(query);
      const rows = result.rows.slice(0, maxRows).map(plain);
      return { items: rows, rows: rows.length, truncated: result.rows.length > maxRows, columns: result.fields.map((f: FieldDef) => f.name) };
    } catch (error) {
      throw new ReadFailure(kindOf(error, connected), `db.query (${slot}): ${mask(error instanceof Error ? error.message : String(error))}`);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.end().catch(() => undefined);
    }
  }
}

/**
 * M79-T2: a database credential's connection still works: it connects, read-only, and `SELECT 1`. What fails says so
 * without the connection string or its password.
 */
export async function pingDatabase(connectionString: string, timeoutMs: number, open: Connect = connect): Promise<void> {
  const password = passwordOf(connectionString);
  const mask = (text: string) => [connectionString, ...(password.length >= 4 ? [password] : [])].reduce((m, s) => m.split(s).join("•••"), text);
  const client = open(connectionString, timeoutMs);
  client.on("error", () => undefined);
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await client.query("SELECT 1");
  } catch (error) {
    throw new ReadFailure(kindOf(error, connected), mask(error instanceof Error ? error.message : String(error)));
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * M75-T3: a failed query by kind. The server refusing who connects (28P01 a wrong password, 28000 no such role or no
 * way in for it) is the credential's; anything else before the query ran (a host or a database that isn't there, a
 * refused connection, a timeout, TLS) the connection's; after it, the query's (an SQL error, its statement timeout).
 */
function kindOf(error: unknown, connected: boolean): ReadFailureCause {
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code.startsWith("28")) return "auth";
  return connected ? "answer" : "connection";
}

/** M75-T4: a connection string as the log names it: `postgres://host:port/database`, without who or a password. */
export function databaseOf(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    return `postgres://${url.hostname.toLowerCase()}:${url.port || "5432"}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return "postgres://unknown";
  }
}

/** A connection string's password, as written in it (decoded); "" without one. */
function passwordOf(connectionString: string): string {
  try {
    return decodeURIComponent(new URL(connectionString).password);
  } catch {
    return "";
  }
}

/** A row as JSON: dates as ISO text, bytes as their size. */
function plain(row: Item): Item {
  return Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column,
      value instanceof Date ? value.toISOString() : Buffer.isBuffer(value) ? `<${value.length} bytes>` : value,
    ]),
  );
}
