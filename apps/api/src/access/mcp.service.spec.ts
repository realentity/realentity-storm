import { type AuthenticatedAccess } from "../auth/public.decorator";
import { defaultCatalog } from "@realentity/storm-steps";
import { type BundlesService } from "../bundles/bundles.service";
import { DesignService } from "./design.service";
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
  design: false,
  grants: [{ appId: "a", typeId: "id-1", read: true, write: false, changeMine: false, run: false }],
};

// M81-T7 (the review's finding): a tool's answer is masked in both its forms, the text one too
describe("McpService", () => {
  it("masks sealed values in a tool's text and structured answers", async () => {
    const data = { apps: () => Promise.resolve([{ appId: "a", nested: { secret: SEALED } }]) } as unknown as PublicDataService;
    const mcp = new McpService(data, {} as PublicRunsService, {} as DesignService);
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
  const mcp = new McpService(data, {} as PublicRunsService, {} as DesignService);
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

// The audit and hints (after M81): what the access log says of a call, and the tools' annotations
describe("McpService, the access log and the hints", () => {
  const mcp = new McpService({} as PublicDataService, {} as PublicRunsService, new DesignService(defaultCatalog(), {} as BundlesService));
  const everything = { ...access, grants: [grant({ read: true, write: true, changeMine: true }), grant({ typeId: null, run: true })] };

  it("says a call's tool and the App and type it names, never a value", () => {
    expect(mcp.describe(call(1, "change_item", { app: "memos", type: "memo", key: "my secret key", values: { title: "private" } }))).toBe("tools/call change_item memos/memo");
    expect(mcp.describe(call(1, "run_pipeline", { app: "api_check", pipeline: "wait_at_gate" }))).toBe("tools/call run_pipeline api_check/wait_at_gate");
    expect(mcp.describe(call(1, "list_apps"))).toBe("tools/call list_apps");
    expect(mcp.describe({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBe("tools/list");
  });

  it("writes only names a tool takes, in their shape: anything else is a ?", () => {
    expect(mcp.describe(call(1, "drop_everything"))).toBe("tools/call ?");
    expect(mcp.describe(call(1, "find_items", { app: "memos; DROP", type: "a b", where: [{ field: "x", op: "eq", value: "secret" }] }))).toBe("tools/call find_items");
    expect(mcp.describe({ jsonrpc: "2.0", id: 1, method: "x".repeat(41) })).toBe("?");
    expect(mcp.describe("not json-rpc")).toBe("?");
    expect(mcp.describe(null)).toBe("?");
    expect(mcp.describe({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_item", arguments: null } })).toBe("tools/call get_item");
    expect(mcp.describe(call(1, "get_item", { app: "a".repeat(65), type: "memo" }))).toBe("tools/call get_item memo");
  });

  it("says a batch's first five and how many more", () => {
    const pings = Array.from({ length: 7 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }));
    expect(mcp.describe(pings)).toBe("ping; ping; ping; ping; ping; +2 more");
    expect(mcp.describe(pings.slice(0, 5))).toBe("ping; ping; ping; ping; ping");
    expect(mcp.describe([call(1, "get_run", { runId: "r" }), { jsonrpc: "2.0", method: "notifications/initialized" }])).toBe("tools/call get_run; notifications/initialized");
  });

  it("gives each tool its hints: the reads read only, a delete destructive, a run reaching outside", async () => {
    const listed = (await mcp.handle(everything, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: { name: string; annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean } }[] };
    };
    const hints = Object.fromEntries(listed.result.tools.map((tool) => [tool.name, tool.annotations]));
    expect(Object.keys(hints).sort()).toEqual(["add_item", "change_item", "delete_item", "describe_type", "find_items", "get_item", "get_run", "list_apps", "run_pipeline"]);
    for (const read of ["list_apps", "describe_type", "find_items", "get_item", "get_run"]) expect(hints[read]).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(hints.add_item).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(hints.change_item).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(hints.delete_item).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(hints.run_pipeline).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  });
});

// M82-T2: the design tools, listed only with the Design right, beside what the grants give
describe("McpService, the design tools", () => {
  const mcp = new McpService({} as PublicDataService, {} as PublicRunsService, new DesignService(defaultCatalog(), {} as BundlesService));
  const DESIGN = ["check", "list_examples", "list_steps", "read_example", "read_format", "read_guide", "read_step"];
  const listed = async (over: Partial<AuthenticatedAccess>) =>
    ((await mcp.handle({ ...access, ...over }, { jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } }).result.tools;

  it("lists them only with Design, all of them read only; a reader's tools stay the same", async () => {
    expect((await listed({ design: true, grants: [] })).map((t) => t.name).sort()).toEqual(DESIGN);
    expect((await listed({ design: true, grants: [] })).every((t) => t.annotations.readOnlyHint)).toBe(true);
    expect((await listed({ design: false })).map((t) => t.name).sort()).toEqual(["describe_type", "find_items", "get_item", "list_apps"]);
    expect((await listed({ design: true })).map((t) => t.name).sort()).toEqual([...DESIGN, "describe_type", "find_items", "get_item", "list_apps"].sort());
  });

  it("answers them, and refuses them without Design as a tool that isn't there", async () => {
    const answer = (await mcp.handle({ ...access, design: true }, call(1, "read_step", { types: ["data.save", "no.such"] }))) as Called;
    expect(answer.result.isError).toBeUndefined();
    expect(answer.result.structuredContent).toEqual(expect.objectContaining({ unknown: ["no.such"] }));
    const format = (await mcp.handle({ ...access, design: true }, call(2, "read_format", { part: "nothing" }))) as Called;
    expect(format.result.isError).toBe(true);
    const refused = (await mcp.handle({ ...access, design: false }, call(3, "read_guide"))) as Called;
    expect(refused.result).toEqual({ content: [{ type: "text", text: "No such tool" }], isError: true });
  });
});
