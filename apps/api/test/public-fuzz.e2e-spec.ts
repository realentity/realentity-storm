import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AccessTokenMadeView, type AppDetailView } from "@realentity/storm-shared";
import fc from "fast-check";
import { authenticator } from "otplib";
import request from "supertest";
import { ACCESS_LIMITS } from "../src/auth/token-gate.service";
import { forgetCode } from "./support/access";
import { createTestApp, type TestApp } from "./support/test-app";

const MINE = `
title: Fuzz mine
acronym: fuzz_mine
types:
  note:
    mine: true
    key: text
    fields:
      text: { type: text, required: true }
      size: { type: number }
      tags: { type: list, of: text }
`;

/** Another App, never granted: what it holds must never come back. */
const HIDDEN = `
title: Fuzz hidden
acronym: fuzz_hidden
types:
  secret:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
`;
const MARKER = "hidden-marker-7f3a";

const LIMITS = { failuresPerAddress: 1_000_000, failureWindowMs: 60_000, blockMs: 60_000, callsPerTokenPerMinute: 1_000_000, logDays: 30 };
/** Answers a malformed or refused call may get: anything else (a 500 first) is a fault. */
const FINE = new Set([200, 201, 204, 400, 403, 404, 409]);

// M81-S4: generated inputs, malformed and oversized, through the API and MCP: never a 500, never another App's data
describe("the public API with generated inputs", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let token: string;
  let hiddenId: string;
  let mineId: string;

  beforeAll(async () => {
    api = await createTestApp({ overrides: [{ provide: ACCESS_LIMITS, useValue: LIMITS }] });
    agent = await api.signedIn();
    db = createPrismaConnection();
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { acronym: { in: ["fuzz_mine", "fuzz_hidden"] } } });
    mineId = ((await agent.post("/api/apps").send({ source: MINE }).expect(201)).body as AppDetailView).appId;
    hiddenId = ((await agent.post("/api/apps").send({ source: HIDDEN }).expect(201)).body as AppDetailView).appId;
    await agent.post(`/api/apps/${mineId}/pages/note`).send({ values: { text: "Milk", size: 1 } }).expect(201);
    const noteType = (await db.client.appType.findFirstOrThrow({ where: { appId: mineId, acronym: "note" } })).typeId;
    await agent.post(`/api/apps/${hiddenId}/pages/secret`).send({ values: { name: MARKER } }).expect(201);
    forgetCode(api);
    token = (
      (
        await agent
          .post("/api/access-tokens")
          .send({
            name: "fuzz",
            code: authenticator.generate(api.totpSecret),
            grants: [
              { appId: mineId, typeId: noteType, read: true, write: true, changeMine: true },
              { appId: mineId, typeId: null, run: true },
            ],
          })
          .expect(201)
      ).body as AccessTokenMadeView
    ).token;
  });

  afterAll(async () => {
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { appId: { in: [mineId, hiddenId] } } });
    await db.close();
    await api.close();
  });

  const bearer = (call: request.Test) => call.set("Authorization", `Bearer ${token}`);
  const check = (status: number, body: unknown, label: string) => {
    expect([label, FINE.has(status) ? "fine" : status]).toEqual([label, "fine"]);
    expect(JSON.stringify(body ?? null)).not.toContain(MARKER);
  };

  // Names that might reach something: the hidden App by acronym and id, traversal, odd text, long text.
  // Built when a test runs: the Apps' ids exist only after beforeAll.
  const refs = () => fc.oneof(
    fc.constantFrom("fuzz_mine", "fuzz_hidden", "note", "secret", "..", "%2e%2e", "fuzz_mine/../fuzz_hidden", "null", "undefined", "__proto__", "constructor"),
    fc.constant(hiddenId),
    fc.constant(mineId),
    fc.string({ minLength: 1, maxLength: 80 }),
    fc.stringMatching(/^[a-z_]{1,70}$/),
  );
  const key = fc.oneof(fc.constantFrom("Milk", MARKER, "../secret", "%00", " "), fc.string({ minLength: 1, maxLength: 600 }));
  const json = fc.jsonValue({ maxDepth: 4 });
  const path = (s: string) => encodeURIComponent(s);

  it("answers every generated list, filter and sort without a fault or another App's data", async () => {
    await fc.assert(
      fc.asyncProperty(refs(), refs(), fc.option(fc.oneof(json.map((v) => JSON.stringify(v)), fc.string({ maxLength: 300 }))), fc.option(fc.string({ maxLength: 210 })), fc.option(fc.integer({ min: -5, max: 2000 })), fc.option(fc.integer({ min: -5, max: 2_000_000 })), async (app, type, where, sort, limit, offset) => {
        const query = new URLSearchParams();
        if (where !== null) query.set("where", where);
        if (sort !== null) query.set("sort", sort);
        if (limit !== null) query.set("limit", String(limit));
        if (offset !== null) query.set("offset", String(offset));
        const answer = await bearer(request(api.http).get(`/api/v1/apps/${path(app)}/types/${path(type)}/items?${query.toString()}`));
        check(answer.status, answer.body, `list ${app}/${type}`);
      }),
      { numRuns: 150 },
    );
  });

  it("answers every generated read and write without a fault or another App's data", async () => {
    await fc.assert(
      fc.asyncProperty(refs(), refs(), key, fc.oneof(fc.record({ values: fc.dictionary(fc.string({ maxLength: 30 }), json, { maxKeys: 8 }) }), json), fc.constantFrom("get", "post", "patch", "delete"), async (app, type, itemKey, body, method) => {
        const base = `/api/v1/apps/${path(app)}/types/${path(type)}/items`;
        const target = method === "post" ? base : `${base}/${path(itemKey)}`;
        const call = request(api.http)[method](target);
        const answer = await bearer(method === "get" || method === "delete" ? call : call.set("Content-Type", "application/json").send(JSON.stringify(body)));
        check(answer.status, answer.body, `${method} ${app}/${type}/${itemKey}`);
      }),
      { numRuns: 200 },
    );
    // Whatever it did, the hidden App's item is as it was.
    const left = await agent.get(`/api/apps/${hiddenId}/pages/secret/${MARKER}`).expect(200);
    expect(JSON.stringify(left.body)).toContain(MARKER);
  });

  it("answers every generated MCP message and tool call without a fault or another App's data", async () => {
    const tools = fc.constantFrom("list_apps", "describe_type", "find_items", "get_item", "add_item", "change_item", "delete_item", "run_pipeline", "get_run", "nothing");
    const args = fc.oneof(
      fc.record({ app: refs(), type: refs(), key, values: fc.dictionary(fc.string({ maxLength: 20 }), json, { maxKeys: 5 }), where: json, sort: fc.string({ maxLength: 40 }), limit: json, runId: refs(), pipeline: refs() }, { requiredKeys: [] }),
      json,
    );
    const message = fc.oneof(
      fc.record({ jsonrpc: fc.constant("2.0"), id: fc.integer(), method: fc.constant("tools/call"), params: fc.record({ name: tools, arguments: args }) }),
      fc.record({ jsonrpc: fc.oneof(fc.constant("2.0"), json), id: json, method: fc.oneof(fc.constantFrom("initialize", "tools/list", "ping"), fc.string({ maxLength: 40 })), params: json }, { requiredKeys: [] }),
      fc.array(json, { maxLength: 25 }),
      json,
    );
    await fc.assert(
      fc.asyncProperty(message, async (body) => {
        const answer = await bearer(request(api.http).post("/api/mcp").set("Content-Type", "application/json").send(JSON.stringify(body)));
        check(answer.status === 202 ? 204 : answer.status, answer.body, `mcp ${JSON.stringify(body).slice(0, 120)}`);
      }),
      { numRuns: 200 },
    );
  });
});
