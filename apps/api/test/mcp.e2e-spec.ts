import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AccessGrantRequest, type AccessTokenMadeView, type AppDetailView } from "@realentity/storm-shared";
import { authenticator } from "otplib";
import request from "supertest";
import { ACCESS_LIMITS } from "../src/auth/token-gate.service";
import { forgetCode } from "./support/access";
import { createTestApp, type TestApp } from "./support/test-app";

const APP = `
title: Mcp notes
acronym: mcp_notes
types:
  note:
    mine: true
    key: text
    fields:
      text: { type: text, required: true }
      size: { type: number }
`;

const LIMITS = { failuresPerAddress: 100_000, failureWindowMs: 60_000, blockMs: 60_000, callsPerTokenPerMinute: 100_000, logDays: 30 };

interface ToolResult {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

// M81-T4: MCP at /api/mcp (M81-I3)
describe("MCP", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let appId: string;
  let noteType: string;
  let next = 1;

  const make = async (name: string, grants: Partial<AccessGrantRequest>[]) => {
    forgetCode(api);
    return ((await agent.post("/api/access-tokens").send({ name, code: authenticator.generate(api.totpSecret), grants }).expect(201)).body as AccessTokenMadeView).token;
  };
  const rpc = (token: string, body: unknown) =>
    request(api.http).post("/api/mcp").set("Authorization", `Bearer ${token}`).set("Accept", "application/json, text/event-stream").send(body as object);
  const call = async (token: string, method: string, params?: unknown) => {
    const answer = await rpc(token, { jsonrpc: "2.0", id: next++, method, ...(params === undefined ? {} : { params }) }).expect(200);
    return answer.body as { result?: unknown; error?: { code: number; message: string } };
  };
  const tool = async (token: string, name: string, args: Record<string, unknown>) => (await call(token, "tools/call", { name, arguments: args })).result as ToolResult;
  const toolNames = async (token: string) => ((await call(token, "tools/list")).result as { tools: { name: string }[] }).tools.map((t) => t.name).sort();

  beforeAll(async () => {
    api = await createTestApp({ overrides: [{ provide: ACCESS_LIMITS, useValue: LIMITS }] });
    agent = await api.signedIn();
    db = createPrismaConnection();
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { acronym: "mcp_notes" } });
    appId = ((await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView).appId;
    noteType = (await db.client.appType.findFirstOrThrow({ where: { appId, acronym: "note" } })).typeId;
    await agent.post(`/api/apps/${appId}/pages/note`).send({ values: { text: "Milk", size: 2 } }).expect(201);
  });

  afterAll(async () => {
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { appId } });
    await db.close();
    await api.close();
  });

  it("speaks MCP: initialize in the client's version, ping, notifications accepted, no stream", async () => {
    const token = await make("client", [{ appId, typeId: noteType, read: true }]);
    const init = (await call(token, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } })).result as {
      protocolVersion: string;
      capabilities: { tools: unknown };
      serverInfo: { name: string };
    };
    expect(init).toEqual(expect.objectContaining({ protocolVersion: "2025-03-26", serverInfo: expect.objectContaining({ name: "storm" }) as unknown }));
    expect(((await call(token, "initialize", { protocolVersion: "1999-01-01" })).result as { protocolVersion: string }).protocolVersion).toBe("2025-06-18");
    expect((await call(token, "ping")).result).toEqual({});
    await rpc(token, { jsonrpc: "2.0", method: "notifications/initialized" }).expect(202);
    expect((await call(token, "nothing/here")).error?.code).toBe(-32601);
    await request(api.http).get("/api/mcp").set("Authorization", `Bearer ${token}`).expect(405);
    const batch = (await rpc(token, [{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }]).expect(200)).body as unknown[];
    expect(batch).toEqual([{ jsonrpc: "2.0", id: "a", result: {} }]);
  });

  it("lists only the tools the grants allow", async () => {
    expect(await toolNames(await make("reader", [{ appId, typeId: noteType, read: true }]))).toEqual(["describe_type", "find_items", "get_item", "list_apps"]);
    expect(await toolNames(await make("writer", [{ appId, typeId: noteType, write: true, changeMine: true }]))).toEqual([
      "add_item",
      "change_item",
      "delete_item",
      "describe_type",
      "list_apps",
    ]);
    expect(await toolNames(await make("runner", [{ appId, typeId: null, run: true }]))).toEqual(["describe_type", "get_run", "list_apps", "run_pipeline"]);
  });

  it("calls the tools through the same grants as the API", async () => {
    const reader = await make("reader-2", [{ appId, typeId: noteType, read: true }]);
    const apps = await tool(reader, "list_apps", {});
    expect(JSON.parse(apps.content[0].text)).toEqual([expect.objectContaining({ acronym: "mcp_notes" })]);
    const found = await tool(reader, "find_items", { app: "mcp_notes", type: "note", where: [{ field: "size", op: "gte", value: 1 }] });
    expect(found.structuredContent).toEqual(expect.objectContaining({ total: 1 }));
    expect((await tool(reader, "get_item", { app: "mcp_notes", type: "note", key: "Milk" })).structuredContent).toEqual(expect.objectContaining({ key: "Milk" }));
    expect((await tool(reader, "describe_type", { app: "mcp_notes", type: "note" })).structuredContent).toEqual(expect.objectContaining({ key: "text", mine: true }));

    // What isn't there and what isn't granted look the same.
    const missing = await tool(reader, "get_item", { app: "mcp_notes", type: "note", key: "Nothing" });
    const elsewhere = await tool(reader, "find_items", { app: "no_such_app", type: "note" });
    expect(missing).toEqual({ content: [{ type: "text", text: "Not found (or not in this token's grants)" }], isError: true });
    expect(elsewhere).toEqual(missing);

    // A tool it isn't given is refused when called anyway.
    expect(await tool(reader, "add_item", { app: "mcp_notes", type: "note", values: { text: "Eggs" } })).toEqual({
      content: [{ type: "text", text: "No such tool" }],
      isError: true,
    });
    expect((await tool(reader, "find_items", { app: "mcp_notes", type: "note", extra: 1 })).isError).toBe(true);
  });

  it("writes a type of mine only with changeMine", async () => {
    const untrusted = await make("untrusted", [{ appId, typeId: noteType, read: true, write: true }]);
    const refused = await tool(untrusted, "add_item", { app: "mcp_notes", type: "note", values: { text: "Eggs" } });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("changeMine");

    const trusted = await make("trusted", [{ appId, typeId: noteType, read: true, write: true, changeMine: true }]);
    expect((await tool(trusted, "add_item", { app: "mcp_notes", type: "note", values: { text: "Eggs", size: 6 } })).structuredContent).toEqual(
      expect.objectContaining({ key: "Eggs" }),
    );
    expect((await tool(trusted, "delete_item", { app: "mcp_notes", type: "note", key: "Eggs" })).structuredContent).toEqual({ deleted: "Eggs" });
  });

  it("is behind the same guard: no token, the session, or a page's Origin is refused", async () => {
    const token = await make("guarded", [{ appId, typeId: noteType, read: true }]);
    await request(api.http).post("/api/mcp").send({ jsonrpc: "2.0", id: 1, method: "ping" }).expect(401);
    await agent.post("/api/mcp").send({ jsonrpc: "2.0", id: 1, method: "ping" }).expect(401);
    await rpc(token, { jsonrpc: "2.0", id: 1, method: "ping" }).set("Origin", "https://evil.example").expect(403);
    await request(api.http).get("/api/v1/token").set("Authorization", `Bearer ${token}`).set("Origin", "https://evil.example").expect(403);
  });

  // After M81: the 401 says the scheme (RFC 6750); MCP-Protocol-Version checked; the access log says the tool and App
  it("answers a 401 with WWW-Authenticate: Bearer, and invalid_token when a token was sent", async () => {
    const none = await request(api.http).post("/api/mcp").send({ jsonrpc: "2.0", id: 1, method: "ping" }).expect(401);
    expect(none.headers["www-authenticate"]).toBe('Bearer realm="Storm"');
    const wrong = await rpc(`storm_${"x".repeat(43)}`, { jsonrpc: "2.0", id: 1, method: "ping" }).expect(401);
    expect(wrong.headers["www-authenticate"]).toBe('Bearer realm="Storm", error="invalid_token"');
    const v1 = await request(api.http).get("/api/v1/apps").expect(401);
    expect(v1.headers["www-authenticate"]).toBe('Bearer realm="Storm"');
  });

  it("takes MCP-Protocol-Version only for a version it speaks; without it, as before", async () => {
    const token = await make("versioned", [{ appId, typeId: noteType, read: true }]);
    for (const version of ["2025-06-18", "2025-03-26", "2024-11-05"]) await rpc(token, { jsonrpc: "2.0", id: 1, method: "ping" }).set("MCP-Protocol-Version", version).expect(200);
    const refused = await rpc(token, { jsonrpc: "2.0", id: 1, method: "ping" }).set("MCP-Protocol-Version", "2099-01-01").expect(400);
    expect(JSON.stringify(refused.body)).toContain("2025-06-18");
    await rpc(token, { jsonrpc: "2.0", id: 1, method: "ping" }).expect(200);
  });

  it("logs each call with its tool and the App and type it names, never a value or a key", async () => {
    const token = await make("audited", [{ appId, typeId: noteType, read: true }]);
    await tool(token, "get_item", { app: "mcp_notes", type: "note", key: "Milk" });
    await tool(token, "find_items", { app: "mcp_notes", type: "note", where: [{ field: "text", op: "eq", value: "Milk" }] });
    const { accessTokenId } = ((await agent.get("/api/access-tokens").expect(200)).body as { accessTokenId: string; name: string }[]).find((t) => t.name === "audited")!;
    let routes: string[] = [];
    for (let i = 0; i < 20 && routes.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      routes = ((await agent.get(`/api/access-tokens/${accessTokenId}/log`).expect(200)).body as { route: string }[]).map((entry) => entry.route);
    }
    expect(routes.sort()).toEqual(["/api/mcp tools/call find_items mcp_notes/note", "/api/mcp tools/call get_item mcp_notes/note"]);
    expect(routes.join(" ")).not.toContain("Milk");
  });
});
