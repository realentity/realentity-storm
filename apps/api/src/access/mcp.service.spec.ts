import { type AuthenticatedAccess } from "../auth/public.decorator";
import { McpService } from "./mcp.service";
import { type PublicDataService } from "./public-data.service";
import { type PublicRunsService } from "./public-runs.service";

const SEALED = { $sealed: { at: "Notes/note/secret/k", ciphertext: "c2VjcmV0LWNpcGhlcnRleHQ=", iv: "x", tag: "y" } };
const access: AuthenticatedAccess = {
  accessTokenId: "t",
  userId: "u",
  name: "client",
  prefix: "storm_abcd",
  expiresAt: null,
  grants: [{ appId: "a", typeId: "id-1", read: true, write: false, changeMine: false, run: false }],
};

// M81-T7 (the review's finding): a tool's answer is masked in both its forms, the text one too
describe("McpService", () => {
  it("masks sealed values in a tool's text and structured answers", async () => {
    const data = { apps: () => Promise.resolve([{ appId: "a", nested: { secret: SEALED } }]) } as unknown as PublicDataService;
    const mcp = new McpService(data, {} as PublicRunsService);
    const answer = (await mcp.handle(access, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_apps", arguments: {} } })) as {
      result: { content: { text: string }[]; structuredContent: unknown };
    };
    expect(answer.result.content[0].text).not.toContain("ciphertext");
    expect(answer.result.content[0].text).toContain("***");
    expect(JSON.stringify(answer.result.structuredContent)).not.toContain("ciphertext");
  });
});

type Grant = AuthenticatedAccess["grants"][number];
const grant = (over: Partial<Grant>): Grant => ({ appId: "a", typeId: "id-1", read: false, write: false, changeMine: false, run: false, ...over });
const call = (id: number, name: string, args: unknown = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
type Called = { result: { content: { text: string }[]; isError?: boolean; structuredContent?: unknown } };

// M81-T7 (mutation testing): the JSON-RPC envelope, the tools by the grants, and the arguments passed on
describe("McpService, its messages and tools", () => {
  const removed: boolean[] = [];
  const data = {
    apps: () => Promise.resolve([]),
    types: () => Promise.resolve([{ typeId: "id-1", acronym: "first" }, { typeId: "id-2", acronym: "second" }]),
    remove: (_access: unknown, _app: string, _type: string, _key: string, force: boolean) => {
      removed.push(force);
      return Promise.resolve();
    },
  } as unknown as PublicDataService;
  const mcp = new McpService(data, {} as PublicRunsService);
  const as = (grants: Grant[]): AuthenticatedAccess => ({ ...access, grants });
  const names = async (grants: Grant[]) =>
    ((await mcp.handle(as(grants), { jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);

  it("answers a batch of 1 to 20 messages, and nothing for notifications only", async () => {
    const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });
    const twenty = await mcp.handle(access, Array.from({ length: 20 }, (_, i) => ping(i)));
    expect(Array.isArray(twenty) && twenty.length).toBe(20);
    expect(await mcp.handle(access, Array.from({ length: 21 }, (_, i) => ping(i)))).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "A batch of 1 to 20 messages" } });
    expect(await mcp.handle(access, [])).toEqual(expect.objectContaining({ error: expect.objectContaining({ code: -32600 }) as unknown }));
    expect(await mcp.handle(access, [{ jsonrpc: "2.0", method: "notifications/initialized" }])).toBeNull();
  });

  it("refuses what isn't a JSON-RPC 2.0 request", async () => {
    for (const message of [5, "text", null]) expect(await mcp.handle(access, message)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Not a JSON-RPC message" } });
    for (const message of [{ jsonrpc: "2.0", id: 1, method: 5 }, { jsonrpc: "1.0", id: 1, method: "ping" }])
      expect(await mcp.handle(access, message)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "Not a JSON-RPC 2.0 request" } });
  });

  it("says its tools don't change while it runs", async () => {
    const answer = (await mcp.handle(access, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })) as { result: { capabilities: unknown } };
    expect(answer.result.capabilities).toEqual({ tools: { listChanged: false } });
  });

  it("lists the tools any of the grants allows", async () => {
    expect(await names([grant({ read: true }), grant({ appId: "b", write: true })])).toEqual(["list_apps", "describe_type", "find_items", "get_item", "add_item", "change_item", "delete_item"]);
    expect(await names([grant({ appId: "b", write: true })])).toEqual(["list_apps", "describe_type", "add_item", "change_item", "delete_item"]);
    expect(await names([grant({}), grant({ appId: "b", read: true })])).toEqual(["list_apps", "describe_type", "find_items", "get_item"]);
    expect(await names([grant({})])).toEqual([]);
  });

  it("finds a type by its id or its acronym", async () => {
    for (const ref of ["second", "id-2"]) {
      const answer = (await mcp.handle(access, call(1, "describe_type", { app: "a", type: ref }))) as Called;
      expect(answer.result.structuredContent).toEqual({ typeId: "id-2", acronym: "second" });
    }
  });

  it("passes force on to a delete only when it is true", async () => {
    const writer = as([grant({ write: true })]);
    removed.length = 0;
    for (const args of [{}, { force: false }, { force: true }]) await mcp.handle(writer, call(1, "delete_item", { app: "a", type: "first", key: "k", ...args }));
    expect(removed).toEqual([false, false, true]);
  });

  it("says which argument is wrong, or that the arguments are", async () => {
    const missing = (await mcp.handle(access, call(1, "get_item", { app: "a", type: "first" }))) as Called;
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content[0].text).toMatch(/^Invalid arguments: key /);
    const whole = (await mcp.handle(access, call(1, "get_item", "not an object"))) as Called;
    expect(whole.result.content[0].text).toMatch(/^Invalid arguments: \(arguments\) /);
  });
});
