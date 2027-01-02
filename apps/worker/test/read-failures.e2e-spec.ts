import { KeyRing, seal } from "@realentity/storm-crypto";
import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle, readAppSource, ReadFailure, type ReadFailureCause } from "@realentity/storm-shared";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { type Client } from "pg";
import { type AddressInfo, BlockList } from "node:net";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type OutsideRequestReport, type StepContext } from "../src/runner/step-executor";
import { CredentialVault } from "../src/secrets/credential-vault";
import { SaveStep } from "../src/steps/data-steps";
import { DbQueryStep } from "../src/steps/db-step";
import { HttpFetchStep, HttpRequestStep } from "../src/steps/http-steps";
import { MapToStep } from "../src/steps/map-to-step";
import { Counting, createVersion } from "./support/test-steps";
import { keepTypes } from "./support/type-ids";

jest.setTimeout(60_000);

const KEY = "sk-test-5d1e8b7a";

/** The requests /drop took before it dropped them (M73-T4). */
const dropped: string[] = [];

/** An API answering each way a read can fail, and one that works. */
function api(): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://api.test");
    const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    switch (url.pathname) {
      case "/bills":
        return json(200, {
          data: [
            { id: "pw-12", issuer: { legalName: "Power Co" }, total: { amount: "84.20" } },
            { id: "wt-3", issuer: { legalName: "Water Co" }, total: { amount: "lots" } },
            { id: "gs-1", total: { amount: 3 } },
          ],
        });
      case "/changed":
        return json(200, { results: [{ uid: 1, vendor: "Power Co" }] });
      case "/renamed":
        return json(200, { data: [{ uid: 1, vendor: "Power Co" }, { uid: 2 }] });
      case "/not-a-list":
        return json(200, { data: { id: 1 } });
      case "/created":
        return json(201, { id: 1 });
      case "/401":
        return json(401, { error: "invalid key" });
      case "/403":
        return json(403, { error: "not allowed" });
      case "/404":
        return res.writeHead(404, { "content-type": "text/html" }).end("<html><title>Not found</title><body><p>No such   page</p></body></html>");
      case "/500":
        // An API that says the key back in its error, in its own words.
        return res.writeHead(500, { "content-type": "text/plain" }).end(`boom: Authorization: Bearer ${KEY} at https://api.test/x?apikey=${KEY}`);
      // M84-T2 (G11): a registry's "not found" for a free domain, in JSON, and a page's, with a cache header each.
      case "/free":
        return res.writeHead(404, { "content-type": "application/rdap+json", etag: '"free-1"' }).end(JSON.stringify({ errorCode: 404, title: "Not Found" }));
      case "/free-plain":
        return res.writeHead(404, { "content-type": "text/plain" }).end(JSON.stringify({ errorCode: 404 }));
      case "/free-big":
        return res.writeHead(404, { "content-type": "application/json" }).end(`{"errorCode":404}${" ".repeat(3000)}`); // its first kB alone reads as JSON
      case "/gone":
        return res.writeHead(410, { "content-type": "text/html", etag: '"gone-1"' }).end("<html><body>Gone</body></html>");
      case "/html":
        return res.writeHead(200, { "content-type": "text/html" }).end("<html><body>Sign in</body></html>");
      case "/bad-json":
        return res.writeHead(200, { "content-type": "application/json" }).end("{nope");
      case "/bad-gzip":
        return res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end("not gzip at all");
      case "/slow":
        return undefined; // never answers
      case "/drop": {
        // M73-T4: takes the whole request, then the connection drops before any answer: it went out.
        let body = "";
        req.on("data", (chunk: Buffer) => (body += chunk.toString()));
        req.on("end", () => {
          dropped.push(body);
          req.socket.destroy();
        });
        return undefined;
      }
      default:
        return json(404, {});
    }
  });
}

const BILLS = `
title: Bills
types:
  bill:
    key: bill_key
    fields:
      bill_key: { type: text, required: true }
      issuer: { type: text, required: true }
      amount: { type: money }
`;

// M75-T3: a failed read says which of its kinds went wrong; never a secret in what is kept
describe("read failures by kind (M75-T3)", () => {
  const catalog = defaultCatalog();
  const keys = KeyRing.fromEnv(process.env);
  let db: PrismaConnection;
  let userId: string;
  let server: Server;
  let port = 0;
  /** A port nothing listens on. */
  let closed = 0;
  let fetchStep: HttpFetchStep;
  let requestStep: HttpRequestStep;
  let dbStep: DbQueryStep;
  const credentials: Record<string, string> = {};
  /** M75-T4: what the steps reported for the outside requests' log. */
  let reports: OutsideRequestReport[] = [];

  const resolve = (host: string) =>
    host === "api.test" ? Promise.resolve([{ address: "127.0.0.1", family: 4 }]) : Promise.reject(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" }));

  const store = async (name: string, secret: string, allowedHosts: string[], kind: "DATABASE" | "API_KEY") => {
    const credentialId = randomUUID();
    await db.client.credential.create({ data: { credentialId, userId, name, kind, allowedHosts, ...seal(keys, credentialId, secret) } });
    credentials[name] = credentialId;
  };

  /** The test database, as a user's: its URL changed as `change` says. */
  const database = (change: (url: URL) => void = () => undefined) => {
    const url = new URL(process.env.DATABASE_URL!);
    url.search = "";
    change(url);
    return url;
  };

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    server = api();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
    const spare = createServer();
    await new Promise<void>((done) => spare.listen(0, "127.0.0.1", done));
    closed = (spare.address() as AddressInfo).port;
    await new Promise<void>((done) => spare.close(() => done()));
    const options = { blocked: new BlockList(), resolve };
    const vault = new CredentialVault(db.client, keys);
    fetchStep = new HttpFetchStep(db.client, options, vault);
    requestStep = new HttpRequestStep(options, vault);
    dbStep = new DbQueryStep(vault);
  });

  beforeEach(async () => {
    reports = [];
    await store("api", KEY, ["api.test"], "API_KEY");
    const host = database().hostname.toLowerCase();
    await store("db", database().href, [host, "db.invalid"], "DATABASE");
    await store("db-password", database((u) => (u.password = "not-the-password-9")).href, [host], "DATABASE");
    await store("db-role", database((u) => (u.username = "nobody_here")).href, [host], "DATABASE");
    await store("db-name", database((u) => (u.pathname = "/no_such_database")).href, [host], "DATABASE");
    await store("db-host", database((u) => (u.hostname = "db.invalid")).href, ["db.invalid"], "DATABASE");
  });

  afterEach(async () => {
    await db.client.outsideRequest.deleteMany();
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.credential.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await db.close();
  });

  const context = (): StepContext => ({
    runId: randomUUID(),
    userId,
    pipelineId: randomUUID(),
    stepId: "s",
    stepKey: "read",
    itemIndex: null,
    dryRun: false,
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
    allowedDomains: ["api.test", "nowhere.test"],
    credentials,
    requested: (report) => {
      reports.push(report);
      return Promise.resolve();
    },
  });
  const at = (path: string, host = "api.test", on = port) => `http://${host}:${on}${path}`;
  const fetch = (raw: Record<string, unknown>) => fetchStep.execute(catalog.get("http.fetch")!.input.parse(raw), context());
  const request = (raw: Record<string, unknown>) => requestStep.execute(catalog.get("http.request")!.input.parse({ method: "POST", ...raw }), context());
  const query = (slot: string, sql: string) =>
    dbStep.execute(catalog.get("db.query")!.input.parse({ connection: `{{cred:${slot}}}`, sql, timeoutSeconds: 5 }), { ...context(), credentials: { [slot]: credentials[slot] } });

  /** How a read failed: its kind and its message. */
  const failure = async (read: Promise<unknown>): Promise<{ kind: ReadFailureCause; message: string }> => {
    try {
      await read;
    } catch (error) {
      if (!(error instanceof ReadFailure)) throw error;
      return { kind: error.kind, message: error.message };
    }
    throw new Error("it didn't fail");
  };

  it("an API: unreachable is the connection's, 401 and 403 the credential's, another status the request's", async () => {
    expect(await failure(fetch({ url: at("/bills", "api.test", closed) }))).toEqual({ kind: "connection", message: expect.stringContaining("ECONNREFUSED") as unknown });
    expect(await failure(fetch({ url: at("/bills", "nowhere.test") }))).toEqual({ kind: "connection", message: expect.stringContaining("ENOTFOUND") as unknown });
    expect(await failure(fetch({ url: at("/slow"), timeoutSeconds: 2 }))).toEqual({ kind: "connection", message: expect.stringContaining("didn't answer within 2 s") as unknown });
    expect(await failure(fetch({ url: at("/401"), headers: { Authorization: "Bearer {{cred:api}}" } }))).toEqual({
      kind: "auth",
      message: `${at("/401")} answered 401: {"error":"invalid key"}`,
    });
    expect((await failure(fetch({ url: at("/403") }))).kind).toBe("auth");
    // Another status: its excerpt, a page's as text.
    expect(await failure(fetch({ url: at("/404") }))).toEqual({ kind: "answer", message: `${at("/404")} answered 404: Not found No such page` });
    // The key it says back, masked; what looks like one, blanked.
    const boom = await failure(fetch({ url: at("/500"), headers: { Authorization: "Bearer {{cred:api}}" } }));
    expect(boom.kind).toBe("answer");
    expect(boom.message).toContain("answered 500: boom: Authorization: Bearer •••");
    expect(boom.message).not.toContain(KEY);
    const plain = await failure(fetch({ url: at("/500") }));
    expect(plain.message).toBe(`${at("/500")} answered 500: boom: Authorization: Bearer ••• at https://api.test/x?apikey=•••`);
  });

  // M84-T2 (G11): a status named in answerStatuses is an answer, not cached; any other still fails as its kind
  it("http.fetch reads a status it names as an answer: its status, no items, JSON as json; never cached; another still fails", async () => {
    await db.client.httpCache.deleteMany({ where: { userId } });
    const free = (await fetch({ url: at("/free"), answerStatuses: [404], itemsAt: "data" })) as { items: unknown[]; json: unknown; text: string; documents: { status: number }[] };
    expect(free).toMatchObject({ items: [], json: { errorCode: 404, title: "Not Found" }, text: "", documents: [{ status: 404, notModified: false }] });
    const gone = await fetch({ url: at("/gone"), answerStatuses: [404, 410] });
    expect(gone).toMatchObject({ items: [], json: null, text: "", documents: [{ status: 410 }] });
    expect(await db.client.httpCache.count({ where: { userId } })).toBe(0);
    // JSON without its content type is still JSON; JSON cut off at maxKb is none (never a failure).
    expect(await fetch({ url: at("/free-plain"), answerStatuses: [404] })).toMatchObject({ json: { errorCode: 404 }, documents: [{ status: 404 }] });
    expect(await fetch({ url: at("/free-big"), answerStatuses: [404], maxKb: 1 })).toMatchObject({ json: null, documents: [{ status: 404, truncated: true }] });
    // Several addresses: each as it answered, the free one among them.
    const both = (await fetch({ urls: [at("/free"), at("/not-a-list")], answerStatuses: [404] })) as { documents: { status: number }[] };
    expect(both.documents.map((d) => d.status)).toEqual([404, 200]);
    // Not named, or a server's error: a failure, as before.
    expect((await failure(fetch({ url: at("/free") }))).kind).toBe("answer");
    expect((await failure(fetch({ url: at("/gone"), answerStatuses: [404] }))).kind).toBe("answer");
    expect((await failure(fetch({ url: at("/500"), answerStatuses: [404] }))).kind).toBe("answer");
    // The credential's and the rate limit's can't be named at all.
    expect(() => catalog.get("http.fetch")!.input.parse({ url: at("/401"), answerStatuses: [401] })).toThrow(/401, 403, 407 and 429/);
    expect((await failure(fetch({ url: at("/401"), answerStatuses: [404] }))).kind).toBe("auth");
  });

  it("an API's answer that can't be read is its shape's: not JSON, not where itemsAt says, not a list", async () => {
    expect(await failure(fetch({ url: at("/bad-json") }))).toEqual({ kind: "shape", message: `${at("/bad-json")}: not valid JSON` });
    expect(await failure(fetch({ url: at("/changed"), itemsAt: "data" }))).toEqual({ kind: "shape", message: `${at("/changed")}: the answer has no data (itemsAt)` });
    expect(await failure(fetch({ url: at("/not-a-list"), itemsAt: "data" }))).toEqual({ kind: "shape", message: `${at("/not-a-list")}: data (itemsAt) isn't a list` });
    expect(await failure(fetch({ url: at("/html"), itemsAt: "data" }))).toEqual({
      kind: "shape",
      message: `${at("/html")}: the answer isn't JSON (text/html), so its data (itemsAt) can't be read`,
    });
    expect((await failure(fetch({ url: at("/bad-gzip") }))).kind).toBe("shape");
    // Without itemsAt, a page is text and JSON that isn't a list is json: nothing to fail.
    expect(await fetch({ url: at("/html") })).toMatchObject({ items: [], text: "Sign in" });
    expect(await fetch({ url: at("/not-a-list") })).toMatchObject({ items: [], json: { data: { id: 1 } } });
  });

  it("http.request says the same three: the connection's, the credential's, the request's", async () => {
    expect((await failure(request({ url: at("/x", "api.test", closed), body: {} }))).kind).toBe("connection");
    expect(await failure(request({ url: at("/401"), headers: { Authorization: "Bearer {{cred:api}}" }, body: {} }))).toEqual({
      kind: "auth",
      message: `POST ${at("/401")} answered 401: {"error":"invalid key"}`,
    });
    const boom = await failure(request({ url: at("/500"), headers: { Authorization: "Bearer {{cred:api}}" }, body: {} }));
    expect(boom.kind).toBe("answer");
    expect(boom.message).not.toContain(KEY);
  });

  it("a database: a wrong host or database is the connection's, a wrong password or role the credential's, an SQL error the query's", async () => {
    expect(await query("db", "SELECT 1 AS one")).toMatchObject({ items: [{ one: 1 }] });
    const host = await failure(query("db-host", "SELECT 1"));
    expect(host.kind).toBe("connection");
    expect(host.message).toMatch(/^db\.query \(db-host\): .*db\.invalid/);
    expect(await failure(query("db-name", "SELECT 1"))).toEqual({ kind: "connection", message: expect.stringContaining('database "no_such_database" does not exist') as unknown });
    const password = await failure(query("db-password", "SELECT 1"));
    expect(password).toEqual({ kind: "auth", message: expect.stringContaining("password authentication failed") as unknown });
    expect(password.message).not.toContain("not-the-password-9");
    expect((await failure(query("db-role", "SELECT 1"))).kind).toBe("auth");
    expect(await failure(query("db", "SELECT nope FROM nowhere"))).toEqual({ kind: "answer", message: 'db.query (db): relation "nowhere" does not exist' });
    // A server that says the password back, alone: masked all the same.
    const secret = decodeURIComponent(database().password);
    const saying = new DbQueryStep(new CredentialVault(db.client, keys), () => {
      const client = { on: () => undefined, connect: () => Promise.reject(new Error(`no entry for password ${secret}`)), query: () => Promise.resolve(), end: () => Promise.resolve() };
      return client as unknown as Client;
    });
    const said = await failure(saying.execute(catalog.get("db.query")!.input.parse({ connection: "{{cred:db}}", sql: "SELECT 1" }), { ...context(), credentials: { db: credentials.db } }));
    expect(said).toEqual({ kind: "connection", message: "db.query (db): no entry for password •••" });
  });

  // M75-T4: every outside request a step makes, for the log
  it("http.request cut off after it went out (taken, no answer): the connection's, reported with no status", async () => {
    dropped.length = 0;
    expect(await failure(request({ url: at("/drop"), body: { order: 7 } }))).toEqual({ kind: "connection", message: `http://api.test:${port}: socket hang up` });
    expect(dropped).toEqual(['{"order":7}']);
    expect(reports).toEqual([
      { connection: `http://api.test:${port}`, method: "POST", path: "/drop", status: null, failureKind: "connection", durationMs: expect.any(Number) as unknown, using: [] },
    ]);
  });

  it("reports each request: where (never its query), how it went, how long, with what; a refusal before sending is none", async () => {
    await fetch({ url: at("/bills"), query: { apikey: "{{cred:api}}" }, itemsAt: "data" });
    await failure(fetch({ url: at("/401"), headers: { Authorization: "Bearer {{cred:api}}" } }));
    await failure(fetch({ url: at("/x", "api.test", closed) }));
    await failure(request({ url: at("/500"), body: {} }));
    await request({ url: at("/created"), body: {} });
    // Refused by the policy: nothing was sent.
    await expect(fetch({ url: "http://elsewhere.test/x" })).rejects.toThrow("isn't in the pipeline's allowedDomains");
    const origin = `http://api.test:${port}`;
    expect(reports).toEqual([
      { connection: origin, method: "GET", path: "/bills", status: 200, failureKind: null, durationMs: expect.any(Number) as unknown, using: [`credential:${credentials.api}`] },
      { connection: origin, method: "GET", path: "/401", status: 401, failureKind: "auth", durationMs: expect.any(Number) as unknown, using: [`credential:${credentials.api}`] },
      { connection: `http://api.test:${closed}`, method: "GET", path: "/x", status: null, failureKind: "connection", durationMs: expect.any(Number) as unknown, using: [] },
      { connection: origin, method: "POST", path: "/500", status: 500, failureKind: "answer", durationMs: expect.any(Number) as unknown, using: [] },
      { connection: origin, method: "POST", path: "/created", status: 201, failureKind: null, durationMs: expect.any(Number) as unknown, using: [] },
    ]);
    expect(JSON.stringify(reports)).not.toContain(KEY);

    reports = [];
    await query("db", "SELECT 1");
    await failure(query("db-password", "SELECT 1"));
    const url = database();
    const named = `postgres://${url.hostname.toLowerCase()}:${url.port || "5432"}${url.pathname}`;
    expect(reports).toEqual([
      { connection: named, method: "QUERY", path: "", status: null, failureKind: null, durationMs: expect.any(Number) as unknown, using: [`credential:${credentials.db}`] },
      { connection: named, method: "QUERY", path: "", status: null, failureKind: "auth", durationMs: expect.any(Number) as unknown, using: [`credential:${credentials["db-password"]}`] },
    ]);
    expect(JSON.stringify(reports)).not.toContain(`:${decodeURIComponent(url.password)}@`);
    expect(JSON.stringify(reports)).not.toContain(`${url.username}@`);
  });

  describe("in a run", () => {
    let runner: PipelineRunner;

    beforeEach(async () => {
      const app = await db.client.app.create({ data: { userId, name: "Bills", acronym: acronymFromTitle("Bills")! } });
      const version = await db.client.appVersion.create({ data: { appId: app.appId, version: 1, definition: {}, source: BILLS } });
      await db.client.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
      await keepTypes(db.client, app.appId);
      runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([fetchStep, new MapToStep(db.client), new SaveStep(db.client)]));
    });

    const run = async (path: string) => {
      const source = `title: ${randomUUID()}
app: bills
policy: { allowedDomains: [api.test] }
steps:
  - id: fetch
    type: http.fetch
    with: { url: "${at(path)}?apikey=${KEY}", itemsAt: data }
  - id: bills
    type: data.mapTo
    with: { items: "{{fetch.items}}", type: bill, fields: { bill_key: id, issuer: issuer.legalName, amount: total.amount } }
  - id: save
    type: data.save
    with: { type: bill, items: "{{bills.items}}" }
`;
      const versionId = await createVersion(db.client, userId, source, new PipelineCompiler(catalog), { app: readAppSource(BILLS) });
      const runId = await runner.start(versionId, { trigger: "manual" });
      const status = await runner.advance(runId);
      const steps = await db.client.step.findMany({ where: { runId }, orderBy: { startedAt: "asc" } });
      return { status, steps: Object.fromEntries(steps.map((s) => [s.stepKey, s])) };
    };

    it("a failed read's kind is kept on its step, its message without the secret in the address", async () => {
      const { status, steps } = await run("/401");
      expect(status).toBe("FAILED");
      expect(steps.fetch).toMatchObject({ status: "FAILED", failureKind: "auth" });
      expect(steps.fetch.error).toBe(`${at("/401")}?apikey=••• answered 401: {"error":"invalid key"}`);
      expect(steps.fetch.error).not.toContain(KEY);
      // M75-T4: in the outside requests' log, with its run, step, pipeline and App; its query left out.
      const logged = await db.client.outsideRequest.findMany({ where: { runId: steps.fetch.runId } });
      expect(logged).toEqual([
        expect.objectContaining({
          userId,
          stepKey: "fetch",
          stepType: "http.fetch",
          dryRun: false,
          connection: `http://api.test:${port}`,
          method: "GET",
          path: "/401",
          status: 401,
          failureKind: "auth",
          using: [],
          appId: expect.any(String) as unknown,
          pipelineId: expect.any(String) as unknown,
        }),
      ]);
      expect(JSON.stringify(logged)).not.toContain(KEY);
    });

    it("an answer of another shape fails the mapper as the shape's; items that can't be made into bills are left out, said why", async () => {
      const changed = await run("/renamed");
      expect(changed.status).toBe("FAILED");
      expect(changed.steps.bills).toMatchObject({ status: "FAILED", failureKind: "shape" });
      expect(changed.steps.bills.error).toContain("none of the 2 items has ");
      expect(changed.steps.bills.error).toContain("bill_key (id)");
      expect(changed.steps.bills.error).toContain("issuer (issuer.legalName)");

      const { status, steps } = await run("/bills");
      expect(status).toBe("DONE");
      expect(steps.bills.failureKind).toBeNull();
      expect(steps.bills.output).toMatchObject({
        items: [{ bill_key: "pw-12", issuer: "Power Co", amount: 84.2 }],
        invalid: [
          { index: 1, key: "wt-3", problems: [expect.stringMatching(/^amount \(total\.amount\) /) as unknown] },
          { index: 2, key: "gs-1", problems: ["issuer (issuer.legalName) is missing"] },
        ],
      });
      expect(steps.save.output).toMatchObject({ saved: 1 });
    });

    it("a failure that isn't a read's has no kind; what looks like a secret is blanked in any step's error", async () => {
      const failing = new Counting("http.fetch", () => {
        throw new Error(`a bug, near https://api.test/x?token=${KEY}`);
      });
      runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([failing, new MapToStep(db.client), new SaveStep(db.client)]));
      const { steps } = await run("/bills");
      expect(steps.fetch).toMatchObject({ status: "FAILED", failureKind: null, error: "a bug, near https://api.test/x?token=•••" });
    });
  });
});
