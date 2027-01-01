import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import {
  ACCESS_TOKEN_PATTERN,
  type AccessLogEntryView,
  type AccessTokenMadeView,
  type AccessTokenSelfView,
  type AccessTokenView,
  type AppDetailView,
  type PublicAppView,
} from "@realentity/storm-shared";
import { authenticator } from "otplib";
import request from "supertest";
import { forgetCode } from "./support/access";
import { ACCESS_LIMITS, TokenGate, type AccessLimits } from "../src/auth/token-gate.service";
import { createTestApp, type TestApp } from "./support/test-app";

const NOTES = `
title: Token notes
acronym: token_notes
types:
  note:
    key: text
    fields:
      text: { type: text, required: true }
      owner: { type: text, mine: true }
  tag:
    key: name
    fields:
      name: { type: text, required: true }
`;

const OTHER = `
title: Token other
acronym: token_other
types:
  thing:
    key: name
    fields:
      name: { type: text, required: true }
`;

const LIMITS: AccessLimits = { failuresPerAddress: 1000, failureWindowMs: 60_000, blockMs: 60_000, callsPerTokenPerMinute: 1000, logDays: 30 };

// M81-T1: access tokens, the strict guard, the access log (notes: public API)
describe("access tokens", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let notes: { appId: string; note: string; tag: string };
  let other: { appId: string; thing: string };
  const alerts: string[] = [];

  /** A fresh valid code: the test asks more often than a code changes. */
  const code = () => {
    forgetCode(api);
    return authenticator.generate(api.totpSecret);
  };
  const make = async (body: Record<string, unknown>) =>
    (await agent.post("/api/access-tokens").send({ code: code(), ...body }).expect(201)).body as AccessTokenMadeView;
  const self = (token: string) => request(api.http).get("/api/v1/token").set("Authorization", `Bearer ${token}`);
  const typeId = async (appId: string, acronym: string) =>
    (await db.client.appType.findFirstOrThrow({ where: { appId, acronym }, select: { typeId: true } })).typeId;

  beforeAll(async () => {
    api = await createTestApp({ overrides: [{ provide: ACCESS_LIMITS, useValue: LIMITS }] });
    api.app.get(TokenGate).alert = (text) => {
      alerts.push(text);
      return Promise.resolve();
    };
    agent = await api.signedIn();
    db = createPrismaConnection();
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { acronym: { in: ["token_notes", "token_other", "token_later"] } } });
    const notesApp = (await agent.post("/api/apps").send({ source: NOTES }).expect(201)).body as AppDetailView;
    const otherApp = (await agent.post("/api/apps").send({ source: OTHER }).expect(201)).body as AppDetailView;
    notes = { appId: notesApp.appId, note: await typeId(notesApp.appId, "note"), tag: await typeId(notesApp.appId, "tag") };
    other = { appId: otherApp.appId, thing: await typeId(otherApp.appId, "thing") };
  });

  afterAll(async () => {
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { appId: { in: [notes.appId, other.appId] } } });
    await db.close();
    await api.close();
  });

  it("makes a token with the authenticator code, shows it once, keeps only its hash", async () => {
    await agent.post("/api/access-tokens").send({ name: "No code", grants: [] }).expect(400);
    await agent.post("/api/access-tokens").send({ name: "Bad code", grants: [], code: "000000" }).expect(403);

    const made = await make({ name: "Reader", grants: [{ appId: notes.appId, typeId: notes.note, read: true }] });
    expect(made.token).toMatch(ACCESS_TOKEN_PATTERN);
    expect(made.prefix).toBe(made.token.slice(0, 10));
    expect(made.grants).toEqual([expect.objectContaining({ appId: notes.appId, typeId: notes.note, read: true, write: false, appName: "Token notes" })]);

    const listed = (await agent.get("/api/access-tokens").expect(200)).body as AccessTokenView[];
    expect(JSON.stringify(listed)).not.toContain(made.token);
    expect(listed.find((t) => t.accessTokenId === made.accessTokenId)?.status).toBe("active");
    const row = await db.client.accessToken.findUniqueOrThrow({ where: { accessTokenId: made.accessTokenId } });
    expect(JSON.stringify(row)).not.toContain(made.token.slice(10));

    await agent.post("/api/access-tokens").send({ name: "Reader", grants: [], code: code() }).expect(409);
  });

  // M82-T1: the Design right
  it("makes a token with Design and no grant; Design is changed with the code, as a grant is", async () => {
    const made = await make({ name: "Designer", design: true, grants: [] });
    expect(made).toEqual(expect.objectContaining({ design: true, grants: [] }));
    expect(((await self(made.token).expect(200)).body as { design: boolean }).design).toBe(true);
    // Design reaches no App's data: the token sees no App.
    expect((await request(api.http).get("/api/v1/apps").set("Authorization", `Bearer ${made.token}`).expect(200)).body).toEqual([]);

    const plain = await make({ name: "Plain", grants: [{ appId: notes.appId, typeId: notes.note, read: true }] });
    expect(plain.design).toBe(false);
    expect(((await self(plain.token).expect(200)).body as { design: boolean }).design).toBe(false);
    await agent.patch(`/api/access-tokens/${plain.accessTokenId}`).send({ design: true }).expect(403);
    await agent.patch(`/api/access-tokens/${plain.accessTokenId}`).send({ design: true, code: "000000" }).expect(403);
    expect(((await agent.patch(`/api/access-tokens/${plain.accessTokenId}`).send({ design: true, code: code() }).expect(200)).body as AccessTokenView).design).toBe(true);
    expect(((await self(plain.token).expect(200)).body as { design: boolean }).design).toBe(true);

    await agent.post(`/api/access-tokens/${made.accessTokenId}/revoke`).expect(200);
    await agent.patch(`/api/access-tokens/${made.accessTokenId}`).send({ design: false, code: code() }).expect(409);
    await agent.post("/api/access-tokens").send({ name: "Not a right", code: code(), design: "yes", grants: [] }).expect(400);
  });

  it("refuses grants on an App that isn't the user's or a type of another App", async () => {
    const nowhere = "00000000-0000-4000-8000-0000000dead0";
    await agent.post("/api/access-tokens").send({ name: "x", code: code(), grants: [{ appId: nowhere, typeId: null, run: true }] }).expect(400);
    await agent.post("/api/access-tokens").send({ name: "x", code: code(), grants: [{ appId: notes.appId, typeId: other.thing, read: true }] }).expect(400);
    await agent.post("/api/access-tokens").send({ name: "x", code: code(), grants: [{ appId: notes.appId, typeId: notes.note, run: true }] }).expect(400);
    await agent.post("/api/access-tokens").send({ name: "x", code: code(), expiresAt: "2001-01-01T00:00:00Z", grants: [] }).expect(400);
  });

  // No grant on all of an App's types: read, write and changeMine name the type, and the App's own grant (null) runs only.
  it("refuses read, write or changeMine on the App's own grant, with no type named", async () => {
    for (const rights of [{ read: true }, { write: true }, { write: true, changeMine: true }, { read: true, run: true }]) {
      const refused = await agent.post("/api/access-tokens").send({ name: "All types", code: code(), grants: [{ appId: notes.appId, typeId: null, ...rights }] }).expect(400);
      expect(JSON.stringify(refused.body)).toContain("typeId");
    }
    const made = await make({ name: "Run only", grants: [{ appId: notes.appId, typeId: null, run: true }] });
    await agent.patch(`/api/access-tokens/${made.accessTokenId}`).send({ code: code(), grants: [{ appId: notes.appId, typeId: null, read: true }] }).expect(400);
    expect(((await self(made.token).expect(200)).body as AccessTokenSelfView).grants).toEqual([expect.objectContaining({ typeId: null, read: false, run: true })]);
  });

  it("reaches no type the App gets after the token was made, until it is granted that type", async () => {
    const source = OTHER.replace(/token_other/g, "token_later").replace("Token other", "Token later");
    const later = (await agent.post("/api/apps").send({ source }).expect(201)).body as AppDetailView;
    const thing = await typeId(later.appId, "thing");
    const made = await make({ name: "Later", grants: [{ appId: later.appId, typeId: thing, read: true, write: true }] });
    const v1 = (path: string) => request(api.http).get(`/api/v1${path}`).set("Authorization", `Bearer ${made.token}`);
    await v1("/apps/token_later/types/thing/items").expect(200);

    await agent.put(`/api/apps/${later.appId}`).send({ source: `${source}  extra:\n    key: name\n    fields:\n      name: { type: text, required: true }\n` }).expect(200);
    const extra = await typeId(later.appId, "extra");
    await v1("/apps/token_later/types/extra/items").expect(404);
    await request(api.http).post("/api/v1/apps/token_later/types/extra/items").set("Authorization", `Bearer ${made.token}`).send({ values: { name: "x" } }).expect(404);
    expect(((await v1("/apps").expect(200)).body as PublicAppView[]).map((app) => app.types.map((t) => t.acronym))).toEqual([["thing"]]);

    await agent
      .patch(`/api/access-tokens/${made.accessTokenId}`)
      .send({ code: code(), grants: [{ appId: later.appId, typeId: thing, read: true, write: true }, { appId: later.appId, typeId: extra, read: true }] })
      .expect(200);
    await v1("/apps/token_later/types/extra/items").expect(200);
    await db.client.app.delete({ where: { appId: later.appId } });
  });

  it("lets a token in to its own route and says what it may do, never its value", async () => {
    const made = await make({
      name: "Self",
      grants: [
        { appId: notes.appId, typeId: notes.note, read: true },
        { appId: notes.appId, typeId: null, run: true },
      ],
    });
    const body = (await self(made.token).expect(200)).body as AccessTokenSelfView;
    expect(body).toEqual({ name: "Self", prefix: made.prefix, expiresAt: null, design: false, grants: expect.any(Array) as unknown });
    expect(body.grants).toHaveLength(2);
    expect(body.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ appId: notes.appId, typeId: notes.note, read: true, run: false, typeTitle: expect.any(String) as string }),
        // The App's own grant: run, on no type.
        expect.objectContaining({ appId: notes.appId, typeId: null, read: false, run: true, typeTitle: null }),
      ]),
    );
    expect(JSON.stringify(body)).not.toContain(made.token);
  });

  // M81-S1: the token
  it("refuses no token, a malformed, wrong, expired or revoked one, all the same way", async () => {
    const made = await make({ name: "Soon revoked", grants: [{ appId: notes.appId, typeId: notes.note, read: true }] });
    await self(made.token).expect(200);

    const wrong = `storm_${"A".repeat(43)}`;
    const answers = await Promise.all([
      request(api.http).get("/api/v1/token"),
      request(api.http).get("/api/v1/token").set("Authorization", "Bearer"),
      request(api.http).get("/api/v1/token").set("Authorization", `Bearer ${wrong}`),
      request(api.http).get("/api/v1/token").set("Authorization", `bearer ${made.token}`),
      request(api.http).get("/api/v1/token").set("Authorization", `Bearer  ${made.token}`),
      request(api.http).get("/api/v1/token").set("Authorization", `Bearer ${made.token} extra`),
      request(api.http).get("/api/v1/token").set("Authorization", `Basic ${made.token}`),
      request(api.http).get("/api/v1/token").set("Authorization", `Bearer ${made.token.slice(0, -1)}`),
      request(api.http).get(`/api/v1/token?token=${made.token}`),
    ]);
    for (const answer of answers) {
      expect(answer.status).toBe(401);
      expect(answer.body).toEqual({ statusCode: 401, message: "Unauthorized" });
    }

    await agent.post(`/api/access-tokens/${made.accessTokenId}/revoke`).expect(200);
    const revoked = await self(made.token).expect(401);
    expect(revoked.body).toEqual({ statusCode: 401, message: "Unauthorized" });
    expect(((await agent.get("/api/access-tokens").expect(200)).body as AccessTokenView[]).find((t) => t.accessTokenId === made.accessTokenId)?.status).toBe(
      "revoked",
    );
    await agent.patch(`/api/access-tokens/${made.accessTokenId}`).send({ code: code(), grants: [] }).expect(409);

    const expiring = await make({ name: "Expiring", expiresAt: new Date(Date.now() + 1500).toISOString(), grants: [{ appId: notes.appId, typeId: notes.note, read: true }] });
    await self(expiring.token).expect(200);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await self(expiring.token).expect(401);
  });

  it("refuses a deleted token", async () => {
    const made = await make({ name: "Deleted", grants: [{ appId: notes.appId, typeId: notes.note, read: true }] });
    await agent.delete(`/api/access-tokens/${made.accessTokenId}`).expect(204);
    await self(made.token).expect(401);
    await agent.delete(`/api/access-tokens/${made.accessTokenId}`).expect(404);
  });

  it("never takes the session cookie on a token route, nor a token on a session route", async () => {
    const made = await make({ name: "Worlds", grants: [{ appId: notes.appId, typeId: notes.note, read: true }] });
    // Signed in, without a token: the public API refuses the cookie.
    await agent.get("/api/v1/token").expect(401);
    // Signed in, with the token too: a session route refuses the token, whatever the cookie.
    await agent.get("/api/settings").set("Authorization", `Bearer ${made.token}`).expect(401);
    await agent.get("/api/settings").set("Authorization", "Bearer x").expect(401);
    await agent.get("/api/settings").expect(200);
    // A token can't manage tokens.
    await request(api.http).get("/api/access-tokens").set("Authorization", `Bearer ${made.token}`).expect(401);
  });

  it("changes grants and expiry only with the code, a name without; an App deleted takes its grants", async () => {
    const made = await make({ name: "Changing", grants: [{ appId: other.appId, typeId: other.thing, read: true }] });
    await agent.patch(`/api/access-tokens/${made.accessTokenId}`).send({ grants: [] }).expect(403);
    await agent.patch(`/api/access-tokens/${made.accessTokenId}`).send({ expiresAt: null }).expect(403);
    const renamed = (await agent.patch(`/api/access-tokens/${made.accessTokenId}`).send({ name: "Renamed" }).expect(200)).body as AccessTokenView;
    expect(renamed.name).toBe("Renamed");
    const changed = (
      await agent
        .patch(`/api/access-tokens/${made.accessTokenId}`)
        .send({ code: code(), grants: [{ appId: other.appId, typeId: other.thing, read: true, write: true, changeMine: true }, { appId: notes.appId, typeId: notes.tag, read: true }] })
        .expect(200)
    ).body as AccessTokenView;
    expect(changed.grants).toHaveLength(2);

    const scratch = (await agent.post("/api/apps").send({ source: OTHER.replace(/token_other/g, "token_scratch").replace("Token other", "Token scratch") }).expect(201)).body as AppDetailView;
    await agent.patch(`/api/access-tokens/${made.accessTokenId}`).send({ code: code(), grants: [{ appId: scratch.appId, typeId: await typeId(scratch.appId, "thing"), read: true }] }).expect(200);
    await db.client.app.delete({ where: { appId: scratch.appId } });
    expect(((await self(made.token).expect(200)).body as AccessTokenSelfView).grants).toEqual([]);
  });

  it("logs every call by the route's pattern, refused ones too, never the token", async () => {
    const made = await make({ name: "Logged", grants: [{ appId: notes.appId, typeId: notes.note, read: true }] });
    await self(made.token).expect(200);
    await self(made.token).expect(200);
    // Written after the answer: wait for it.
    let log: AccessLogEntryView[] = [];
    for (let i = 0; i < 20 && log.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      log = (await agent.get(`/api/access-tokens/${made.accessTokenId}/log`).expect(200)).body as AccessLogEntryView[];
    }
    expect(log).toHaveLength(2);
    expect(log[0]).toEqual(expect.objectContaining({ method: "GET", route: "/api/v1/token", status: 200 }));

    // A wrong token, refused: in the refusals, without the token either.
    const wrong = `storm_${made.token.slice(6, 30)}${"Z".repeat(19)}`;
    await self(wrong).expect(401);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const refusals = await db.client.accessRefusal.findMany({ orderBy: { at: "desc" }, take: 1 });
    expect(refusals[0]).toEqual(expect.objectContaining({ method: "GET", route: "/api/v1/token", status: 401 }));
    expect(JSON.stringify(await db.client.accessRefusal.findMany())).not.toContain(made.token.slice(10, 30));

    const everything = JSON.stringify(await db.client.accessLogEntry.findMany());
    expect(everything).not.toContain(made.token.slice(10));
    const tokens = JSON.stringify(await db.client.accessToken.findMany());
    expect(tokens).not.toContain(made.token.slice(10));
  });

  it("deletes a token with its log", async () => {
    const made = await make({ name: "Gone", grants: [{ appId: notes.appId, typeId: notes.note, read: true }] });
    await self(made.token).expect(200);
    await agent.delete(`/api/access-tokens/${made.accessTokenId}`).expect(204);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await db.client.accessLogEntry.count({ where: { accessTokenId: made.accessTokenId } })).toBe(0);
    await agent.get(`/api/access-tokens/${made.accessTokenId}/log`).expect(404);
  });
});

// M81-S6: abuse, with a gate of small limits
describe("the token gate's limits", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  const alerts: string[] = [];

  beforeAll(async () => {
    api = await createTestApp({
      overrides: [{ provide: ACCESS_LIMITS, useValue: { failuresPerAddress: 3, failureWindowMs: 60_000, blockMs: 60_000, callsPerTokenPerMinute: 4, logDays: 30 } }],
    });
    api.app.get(TokenGate).alert = (text) => {
      alerts.push(text);
      return Promise.resolve();
    };
    agent = await api.signedIn();
    db = createPrismaConnection();
    await db.client.accessToken.deleteMany();
  });

  afterAll(async () => {
    await db.client.accessToken.deleteMany();
    await db.close();
    await api.close();
  });

  it("limits a token's calls per minute", async () => {
    forgetCode(api);
    const made = (await agent.post("/api/access-tokens").send({ name: "Busy", code: authenticator.generate(api.totpSecret), grants: [] }).expect(201))
      .body as AccessTokenMadeView;
    for (let i = 0; i < 4; i++) await request(api.http).get("/api/v1/token").set("Authorization", `Bearer ${made.token}`).expect(200);
    await request(api.http).get("/api/v1/token").set("Authorization", `Bearer ${made.token}`).expect(429);
  });

  it("counts each message of an MCP batch as a call", async () => {
    forgetCode(api);
    const made = (await agent.post("/api/access-tokens").send({ name: "Batcher", code: authenticator.generate(api.totpSecret), grants: [] }).expect(201))
      .body as AccessTokenMadeView;
    const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });
    // Four a minute: a batch of four is the whole minute's, then nothing more.
    await request(api.http).post("/api/mcp").set("Authorization", `Bearer ${made.token}`).send([ping(1), ping(2), ping(3), ping(4)]).expect(200);
    await request(api.http).post("/api/mcp").set("Authorization", `Bearer ${made.token}`).send(ping(5)).expect(429);
  });

  it("writes nothing for a call without a token: it can't fill the database", async () => {
    const before = await db.client.accessRefusal.count();
    for (let i = 0; i < 5; i++) await request(api.http).get("/api/v1/apps").expect(401);
    await request(api.http).get("/api/v1/apps").set("Origin", "https://page.example").expect(403);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await db.client.accessRefusal.count()).toBe(before);
  });

  it("blocks an address after too many refused attempts, a good token too, and tells it once", async () => {
    forgetCode(api);
    const made = (await agent.post("/api/access-tokens").send({ name: "Good", code: authenticator.generate(api.totpSecret), grants: [] }).expect(201))
      .body as AccessTokenMadeView;
    // Calls without a token don't count: they guess nothing.
    for (let i = 0; i < 5; i++) await request(api.http).get("/api/v1/token").expect(401);
    await request(api.http).get("/api/v1/token").set("Authorization", `Bearer ${made.token}`).expect(200);
    for (let i = 0; i < 3; i++) await request(api.http).get("/api/v1/token").set("Authorization", `Bearer storm_${"B".repeat(43)}`).expect(401);
    await request(api.http).get("/api/v1/token").set("Authorization", `Bearer ${made.token}`).expect(429);
    await request(api.http).get("/api/v1/token").set("Authorization", `Bearer storm_${"B".repeat(43)}`).expect(429);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("blocked for 1 minute.");
    expect(alerts[0]).not.toContain("BBBB");
    // The session routes aren't the gate's: the user isn't locked out of Storm.
    await agent.get("/api/settings").expect(200);
  });
});
