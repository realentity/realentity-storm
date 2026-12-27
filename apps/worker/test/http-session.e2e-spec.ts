import { KeyRing, payloadHash } from "@realentity/storm-crypto";
import { createPrismaConnection, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle, isSealed, maskSealed, readAppSource, ReadFailure, sealedAt, sealedToken, type SealedValue } from "@realentity/storm-shared";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { type AddressInfo, BlockList } from "node:net";
import { TestEnvironment } from "@realentity/storm-testing";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { CredentialVault } from "../src/secrets/credential-vault";
import { ReadStep } from "../src/steps/entity-steps";
import { HttpRequestStep, HttpSessionStep } from "../src/steps/http-steps";
import { MapStep } from "../src/steps/map-alert-steps";
import { catalog, compiler, createVersion } from "./support/test-steps";
import { createRow, keepTypes, placeOf, typeIdOf } from "./support/type-ids";

jest.setTimeout(60_000);

// Made-up values: what the stand-in server takes and gives.
const APP_PASSWORD = "abcd-efgh-ijkl-mnop";
const TOKEN = "eyJ0eXAiOiJhdCtqd3QifQ.session-token-7f3a";
const REFRESH = "eyJ0eXAiOiJyZWZyZXNoIn0.refresh-token-91c2";
const EMAIL = "me@mail.example";

const APP = `
title: Posts
types:
  bluesky:
    mine: true
    key: handle
    fields:
      handle: { type: text, required: true }
      app_password: { type: text, encrypted: true, required: true }
`;

/** Logs in with the account's app password, then posts with the session's token. */
const PIPELINE = (port: number, { session = "/xrpc/com.atproto.server.createSession", postHost = "bsky.test" } = {}) => `
title: Post
app: posts
policy: { allowedDomains: [bsky.test, other.test] }
steps:
  - id: accounts
    type: data.read
    with: { type: bluesky, limit: 1 }
  - id: account
    type: data.map
    with: { from: "{{accounts.items}}", expression: "$[0]" }
  - id: session
    type: http.session
    with:
      url: "http://bsky.test:${port}${session}"
      body: { identifier: "{{account.value.handle}}", password: "{{account.value.app_password}}" }
      keep: [accessJwt]
  - id: post
    type: http.request
    with:
      method: POST
      url: "http://${postHost}:${port}/xrpc/com.atproto.repo.createRecord"
      headers: { Authorization: "Bearer {{session.accessJwt}}" }
      body: { repo: "{{account.value.handle}}", collection: app.bsky.feed.post, record: { text: "Hello" } }
`;

/** A stand-in for Bluesky: a session for the right app password, a post for its token, and what each was sent. */
class Bluesky {
  received: { host?: string; path: string; authorization?: string; body: string }[] = [];
  port = 0;
  private server!: Server;
  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const path = new URL(req.url ?? "/", "http://bsky.test").pathname;
        this.received.push({ host: req.headers.host?.split(":")[0], path, authorization: req.headers.authorization, body });
        const json = (status: number, answer: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
        if (path === "/xrpc/com.atproto.server.createSession") {
          const { password } = JSON.parse(body) as { password?: string };
          if (password !== APP_PASSWORD) return json(401, { error: "AuthenticationRequired", message: "Invalid identifier or password" });
          return json(200, { accessJwt: TOKEN, refreshJwt: REFRESH, did: "did:plc:abc123", handle: "me.bsky.test", email: EMAIL });
        }
        if (path === "/no-token") return json(200, { did: "did:plc:abc123", email: EMAIL });
        // A login that says what it was sent back when it fails.
        if (path === "/echo-login") return json(401, { error: "AuthenticationRequired", sent: JSON.parse(body) as unknown });
        if (path === "/xrpc/com.atproto.repo.createRecord") {
          // An API that says the token back when it fails, as some do.
          if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: "InvalidToken", got: req.headers.authorization });
          if (req.headers.host?.startsWith("other.test")) return json(500, { error: `boom for ${req.headers.authorization}` });
          return json(200, { uri: "at://did:plc:abc123/app.bsky.feed.post/3kxyz", cid: "bafy" });
        }
        return json(404, {});
      });
    });
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.port = (this.server.address() as AddressInfo).port;
  }
  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((done) => this.server.close(() => done()));
  }
}

// M59-T8: http.session logs in for its run; of the answer only what it keeps, sealed, sent only back to its host
describe("http.session (M59-T8)", () => {
  const keys = KeyRing.fromEnv(process.env);
  const resolve = (host: string) =>
    host === "bsky.test" || host === "other.test" ? Promise.resolve([{ address: "127.0.0.1", family: 4 }]) : Promise.reject(new Error(`ENOTFOUND ${host}`));
  const http = { resolve, blocked: new BlockList() };
  let db: PrismaConnection;
  let userId: string;
  let bluesky: Bluesky;
  let vault: CredentialVault;
  let runner: PipelineRunner;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    bluesky = new Bluesky();
    await bluesky.start();
    vault = new CredentialVault(db.client, keys);
    runner = new PipelineRunner(
      db.client,
      catalog,
      new ExecutorRegistry([new ReadStep(db.client), new MapStep(), new HttpSessionStep(http, vault), new HttpRequestStep(http, vault)]),
    );
  });

  beforeEach(() => {
    bluesky.received = [];
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await bluesky.stop();
    await db.close();
  });

  /** The Posts App with an account, its app password sealed as the field's value; the pipeline's version in it. */
  async function posts(password = APP_PASSWORD, options?: Parameters<typeof PIPELINE>[1]) {
    const app = await db.client.app.create({ data: { userId, name: "Posts", acronym: acronymFromTitle("Posts")! } });
    const version = await db.client.appVersion.create({ data: { appId: app.appId, version: 1, definition: {}, source: APP } });
    await db.client.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(db.client, app.appId);
    const sealed = vault.sealFor(sealedAt({ ...(await placeOf(db.client, app.appId, "bluesky", "app_password")), key: "me.bsky.test" }), password);
    await createRow(db.client, {
      data: {
        appId: app.appId,
        typeId: await typeIdOf(db.client, app.appId, "bluesky"),
        key: "me.bsky.test",
        value: { handle: "me.bsky.test" },
        mine: { app_password: sealed as unknown as Prisma.InputJsonObject },
      },
    });
    return createVersion(db.client, userId, PIPELINE(bluesky.port, options), compiler, { app: readAppSource(APP) });
  }

  /** Everything the run kept: its steps, proposals and the outside requests' log, as text. */
  const keptOf = async (runId: string) =>
    JSON.stringify([
      await db.client.step.findMany({ where: { runId } }),
      await db.client.proposal.findMany({ where: { runId } }),
      await db.client.outsideRequest.findMany({ where: { runId } }),
    ]);

  const approve = async (runId: string) => {
    for (const p of await db.client.proposal.findMany({ where: { runId, status: "PENDING_REVIEW" } })) {
      const payload = p.originalPayload as Prisma.InputJsonValue;
      await db.client.proposal.update({ where: { proposalId: p.proposalId }, data: { status: "APPROVED", finalPayload: payload, payloadHash: payloadHash(payload) } });
    }
  };

  it("logs in, keeps only the token, sealed; the post is sent with it after its gate; nothing kept holds a secret", async () => {
    const runId = await runner.start(await posts(), { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    expect(bluesky.received.map((r) => r.path)).toEqual(["/xrpc/com.atproto.server.createSession"]);
    expect(JSON.parse(bluesky.received[0].body)).toEqual({ identifier: "me.bsky.test", password: APP_PASSWORD });

    // The session's output: the token alone, sealed; the refresh token and the email dropped.
    const session = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "session" } });
    const output = session.output as Record<string, unknown>;
    expect(Object.keys(output)).toEqual(["accessJwt"]);
    expect(isSealed(output.accessJwt)).toBe(true);
    // The gate holds the token sealed, as an encrypted field's, and shows it as ***.
    const [gate] = await db.client.proposal.findMany({ where: { runId } });
    const header = (gate.originalPayload as { headers: Record<string, string> }).headers.Authorization;
    expect(header).toMatch(/^Bearer \{\{sealed:/);
    expect(maskSealed(header)).toBe("Bearer ***");

    await approve(runId);
    expect(await runner.advance(runId)).toBe("DONE");
    expect(bluesky.received[1]).toMatchObject({ path: "/xrpc/com.atproto.repo.createRecord", authorization: `Bearer ${TOKEN}` });
    const kept = await keptOf(runId);
    for (const secret of [TOKEN, REFRESH, EMAIL, APP_PASSWORD]) expect(kept).not.toContain(secret);
    // Both requests are in the log, the login without its body.
    expect((await db.client.outsideRequest.findMany({ where: { runId }, orderBy: { at: "asc" } })).map((r) => [r.method, r.path])).toEqual([
      ["POST", "/xrpc/com.atproto.server.createSession"],
      ["POST", "/xrpc/com.atproto.repo.createRecord"],
    ]);
  });

  it("a wrong app password fails the login as auth, and nothing is posted", async () => {
    const runId = await runner.start(await posts("wrong-password-0000"), { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("FAILED");
    const failed = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "session" } });
    expect(failed.error).toContain("answered 401");
    expect(failed.failureKind).toBe("auth");
    expect(bluesky.received.map((r) => r.path)).toEqual(["/xrpc/com.atproto.server.createSession"]);
    expect(await keptOf(runId)).not.toContain("wrong-password-0000");
  });

  it("an answer without the field to keep fails as shape, its other fields not kept", async () => {
    const runId = await runner.start(await posts(APP_PASSWORD, { session: "/no-token" }), { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("FAILED");
    const failed = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "session" } });
    expect([failed.failureKind, failed.error]).toEqual(["shape", expect.stringContaining("answered without accessJwt")]);
    expect(await keptOf(runId)).not.toContain(EMAIL);
  });

  it("its token is refused on another host, before anything is sent there", async () => {
    const runId = await runner.start(await posts(APP_PASSWORD, { postHost: "other.test" }), { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("WAITING_FOR_USER");
    await approve(runId);
    expect(await runner.advance(runId)).toBe("FAILED");
    const failed = await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "post" } });
    expect(failed.error).toContain("A session's token goes only to bsky.test, not other.test");
    expect(bluesky.received.map((r) => r.host)).toEqual(["bsky.test"]);
    expect(await keptOf(runId)).not.toContain(TOKEN);
  });

  describe("the steps alone", () => {
    const context = (runId: string = randomUUID()): StepContext => ({
      runId,
      userId,
      pipelineId: randomUUID(),
      stepId: "s",
      stepKey: "session",
      itemIndex: null,
      dryRun: false,
      recordUsage: () => undefined,
      attention: NO_ATTENTION,
      allowedDomains: ["bsky.test", "other.test"],
    });
    const at = (path: string, host = "bsky.test") => `http://${host}:${bluesky.port}${path}`;
    const login = async (ctx: StepContext) => {
      const password = vault.sealFor(sealedAt({ typeId: randomUUID(), key: "me", fieldId: randomUUID() }), APP_PASSWORD);
      const input = catalog.get("http.session")!.input.parse({
        url: at("/xrpc/com.atproto.server.createSession"),
        body: { identifier: "me.bsky.test", password: sealedToken(password) },
        keep: ["accessJwt"],
      });
      return (await new HttpSessionStep(http, vault).execute(input, ctx)) as { accessJwt: SealedValue };
    };
    const post = (token: SealedValue, ctx: StepContext, host = "bsky.test") =>
      new HttpRequestStep(http, vault).execute(
        catalog.get("http.request")!.input.parse({ method: "POST", url: at("/xrpc/com.atproto.repo.createRecord", host), headers: { Authorization: `Bearer ${sealedToken(token)}` }, body: {} }),
        ctx,
      );

    it("its token opens only in its own run", async () => {
      const { accessJwt } = await login(context("run-1"));
      await expect(post(accessJwt, context("run-1"))).resolves.toMatchObject({ status: 200 });
      await expect(post(accessJwt, context("run-2"))).rejects.toThrow("A session's token is its run's: log in again in this run (http.session)");
      expect(bluesky.received.filter((r) => r.path.endsWith("createRecord"))).toHaveLength(1);
    });

    it("an answer that says the token back is masked", async () => {
      const ctx = context();
      const { accessJwt } = await login(ctx);
      // other.test is refused before sending; the token said back by bsky.test itself, in an error, is masked.
      const echo = new HttpRequestStep(http, vault).execute(
        catalog.get("http.request")!.input.parse({ method: "POST", url: at("/xrpc/com.atproto.repo.createRecord"), headers: { Authorization: `Bearer ${sealedToken(accessJwt)}x` }, body: {} }),
        ctx,
      );
      const error = await echo.then(() => null, (e: unknown) => e as ReadFailure);
      expect(error?.message).toContain("answered 401");
      expect(error?.message).not.toContain(TOKEN);
    });

    it("a failed login that says the password back is masked", async () => {
      const password = vault.sealFor(sealedAt({ typeId: randomUUID(), key: "me", fieldId: randomUUID() }), APP_PASSWORD);
      const input = catalog.get("http.session")!.input.parse({ url: at("/echo-login"), body: { identifier: "me", password: sealedToken(password) }, keep: ["accessJwt"] });
      const error = await new HttpSessionStep(http, vault).execute(input, context()).then(() => null, (e: unknown) => e as ReadFailure);
      expect([error?.kind, error?.message]).toEqual(["auth", expect.stringContaining("answered 401")]);
      expect(error?.message).toContain('"identifier":"me"');
      expect(error?.message).not.toContain(APP_PASSWORD);
    });

    it("a login without a secret is refused, nothing sent", async () => {
      const input = catalog.get("http.session")!.input.parse({ url: at("/xrpc/com.atproto.server.createSession"), body: { identifier: "me", password: APP_PASSWORD }, keep: ["accessJwt"] });
      await expect(new HttpSessionStep(http, vault).execute(input, context())).rejects.toThrow("http.session is a login: nothing secret was sent");
      expect(bluesky.received).toEqual([]);
    });
  });
});
