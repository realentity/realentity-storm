import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AccessGrantRequest, type AccessTokenMadeView, type AppDetailView } from "@realentity/storm-shared";
import { authenticator } from "otplib";
import request from "supertest";
import { ACCESS_LIMITS } from "../src/auth/token-gate.service";
import { forgetCode } from "./support/access";
import { createTestApp, type TestApp } from "./support/test-app";

const APP = `
title: Design notes
acronym: design_notes
types:
  note:
    key: text
    fields:
      text: { type: text, required: true }
`;

const LIMITS = { failuresPerAddress: 100_000, failureWindowMs: 60_000, blockMs: 60_000, callsPerTokenPerMinute: 100_000, logDays: 30 };
const ROUTES = ["/api/v1/design/steps", "/api/v1/design/steps/data.save", "/api/v1/design/formats", "/api/v1/design/formats/app", "/api/v1/design/guide", "/api/v1/design/examples", "/api/v1/design/examples/memos"];

interface ToolResult {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

// M82-T2 (M82-I1): Storm's steps, formats, rules and examples, through /api/v1 and MCP, with the Design right only
describe("designing an App through a token", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let appId: string;
  let noteType: string;
  let next = 1;

  const make = async (name: string, design: boolean, grants: Partial<AccessGrantRequest>[] = []) => {
    forgetCode(api);
    return ((await agent.post("/api/access-tokens").send({ name, design, code: authenticator.generate(api.totpSecret), grants }).expect(201)).body as AccessTokenMadeView).token;
  };
  const get = (token: string, path: string) => request(api.http).get(path).set("Authorization", `Bearer ${token}`);
  const rpc = async (token: string, method: string, params?: unknown) =>
    (await request(api.http).post("/api/mcp").set("Authorization", `Bearer ${token}`).send({ jsonrpc: "2.0", id: next++, method, ...(params === undefined ? {} : { params }) }).expect(200)).body as {
      result: unknown;
    };
  const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => (await rpc(token, "tools/call", { name, arguments: args })).result as ToolResult;

  beforeAll(async () => {
    api = await createTestApp({ overrides: [{ provide: ACCESS_LIMITS, useValue: LIMITS }] });
    agent = await api.signedIn();
    db = createPrismaConnection();
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { acronym: "design_notes" } });
    appId = ((await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView).appId;
    noteType = (await db.client.appType.findFirstOrThrow({ where: { appId, acronym: "note" } })).typeId;
  });

  afterAll(async () => {
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { appId } });
    await db.close();
    await api.close();
  });

  it("gives the steps, formats, rules and examples through /api/v1 with Design", async () => {
    const token = await make("designer", true);
    for (const route of ROUTES) await get(token, route).expect(200);
    expect(((await get(token, "/api/v1/design/steps").expect(200)).body as { text: string }).text).toContain("- data.save");
    expect(((await get(token, "/api/v1/design/steps/data.save").expect(200)).body as { text: string }).text).toContain("data.save");
    await get(token, "/api/v1/design/steps/no.such").expect(404);
    await get(token, "/api/v1/design/formats/nothing").expect(404);
    await get(token, "/api/v1/design/examples/no-such").expect(404);
    expect(((await get(token, "/api/v1/design/formats/app_file").expect(200)).body as { text: string }).text).toContain("pipelines:");
    // The OpenAPI description has them.
    const openapi = (await get(token, "/api/v1/openapi.json").expect(200)).body as { paths: Record<string, unknown> };
    expect(Object.keys(openapi.paths)).toEqual(expect.arrayContaining(["/design/steps", "/design/formats/{part}", "/design/guide", "/design/examples/{id}"]));
  });

  it("refuses them without Design (404, as if not there), whatever the grants", async () => {
    const reader = await make("reader", false, [{ appId, typeId: noteType, read: true, write: true, changeMine: true }, { appId, typeId: null, run: true }]);
    for (const route of ROUTES) await get(reader, route).expect(404);
  });

  it("lists and answers the design tools in MCP only with Design", async () => {
    const token = await make("mcp designer", true);
    const names = ((await rpc(token, "tools/list")).result as { tools: { name: string }[] }).tools.map((t) => t.name).sort();
    expect(names).toEqual(["list_examples", "list_steps", "read_example", "read_format", "read_guide", "read_step"]);
    expect((await tool(token, "list_steps")).content[0].text).toContain("data.save");
    expect((await tool(token, "read_format", { part: "pipeline" })).structuredContent).toEqual(expect.objectContaining({ part: "pipeline" }));
    expect((await tool(token, "read_guide")).content[0].text).toContain("How an App and its pipelines work together");
    expect((await tool(token, "read_example", { id: "memos" })).content[0].text).toContain("app:");
    // Design reaches no data: a Design token has no data tools and sees no App.
    expect(names).not.toContain("list_apps");
    expect((await get(token, "/api/v1/apps").expect(200)).body).toEqual([]);

    const reader = await make("mcp reader", false, [{ appId, typeId: noteType, read: true }]);
    const readerTools = ((await rpc(reader, "tools/list")).result as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(readerTools).not.toContain("read_guide");
    expect((await tool(reader, "read_guide")).isError).toBe(true);
  });
});
