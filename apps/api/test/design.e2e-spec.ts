import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AccessGrantRequest, type AccessTokenMadeView, type AppDetailView, type BundleCheckView } from "@realentity/storm-shared";
import fc from "fast-check";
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
    expect(Object.keys(openapi.paths)).toEqual(expect.arrayContaining(["/design/steps", "/design/formats/{part}", "/design/guide", "/design/examples/{id}", "/design/check"]));
  });

  it("refuses them without Design (404, as if not there), whatever the grants", async () => {
    const reader = await make("reader", false, [{ appId, typeId: noteType, read: true, write: true, changeMine: true }, { appId, typeId: null, run: true }]);
    for (const route of ROUTES) await get(reader, route).expect(404);
  });

  it("lists and answers the design tools in MCP only with Design", async () => {
    const token = await make("mcp designer", true);
    const names = ((await rpc(token, "tools/list")).result as { tools: { name: string }[] }).tools.map((t) => t.name).sort();
    expect(names).toEqual(["check", "list_examples", "list_steps", "read_example", "read_format", "read_guide", "read_step"]);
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

  // M82-T3 (M82-I2, M82-S1): check is Import's own check: they agree on the same files, and check saves nothing
  describe("check", () => {
    const FILE = (stages: boolean, extra = "") => `app:
  title: Check tasks
  acronym: check_tasks
types:
  task:
    key: title
${stages ? "    stages:\n      field: state\n      initial: open\n      states: [open, done]\n      moves:\n        - { from: open, to: [done] }\n" : ""}    fields:
      title: { type: text, required: true }
${extra}pages:
  - list: task
    add: true
    columns: [title]
pipelines:
  tidy:
    title: Tidy
    trigger: manual
    steps:
      - id: tasks
        type: data.read
        with: { type: task }
`;
    const check = (token: string, body: Record<string, unknown>) => request(api.http).post("/api/v1/design/check").set("Authorization", `Bearer ${token}`).send(body);
    const imported = (body: Record<string, unknown>) => agent.post("/api/bundles/check").send(body).expect(201);
    const counts = async () => ({
      apps: await db.client.app.count(),
      appVersions: await db.client.appVersion.count(),
      pipelines: await db.client.pipeline.count(),
      pipelineVersions: await db.client.pipelineVersion.count(),
      items: await db.client.dataEntity.count(),
      runs: await db.client.run.count(),
    });
    let token: string;

    beforeAll(async () => {
      token = await make("checker", true);
      await db.client.app.deleteMany({ where: { acronym: "check_tasks" } });
    });

    afterAll(async () => {
      // Its pipeline first: an App with pipelines isn't deleted (409), and left behind, a later file's cleanup of all Apps
      // fails on them (Pipelines_appId_fkey).
      const app = await db.client.app.findFirst({ where: { acronym: "check_tasks" } });
      if (app) {
        await db.client.pipeline.deleteMany({ where: { appId: app.appId } });
        await agent.delete(`/api/apps/${app.appId}`).expect((res) => expect(res.status).toBeLessThan(300));
      }
    });

    it("says what Import would, for a new file, a wrong one and one there already; saving nothing", async () => {
      const before = await counts();
      const fresh = (await check(token, { text: FILE(true) }).expect(200)).body as BundleCheckView;
      expect(fresh.ok).toBe(true);
      expect(fresh.items.map((i) => [i.kind, i.action])).toEqual([
        ["app", "create"],
        ["pipeline", "create"],
      ]);
      expect(fresh).toEqual((await imported({ text: FILE(true) })).body);

      const wrong = (await check(token, { text: FILE(true).replace("type: data.read", "type: data.nothing") }).expect(200)).body as BundleCheckView;
      expect(wrong.ok).toBe(false);
      expect(JSON.stringify(wrong)).toContain("data.nothing");
      expect(wrong).toEqual((await imported({ text: FILE(true).replace("type: data.read", "type: data.nothing") })).body);
      const unreadable = (await check(token, { text: "app: [" }).expect(200)).body as BundleCheckView;
      expect(unreadable.ok).toBe(false);
      expect(await counts()).toEqual(before);

      // Imported, it is as check said; checked again, it is the same.
      const saved = (await agent.post("/api/bundles").send({ text: FILE(true) }).expect(201)).body as BundleCheckView;
      expect(saved.items.map((i) => [i.kind, i.action])).toEqual([
        ["app", "create"],
        ["pipeline", "create"],
      ]);
      const again = (await check(token, { text: FILE(true) }).expect(200)).body as BundleCheckView;
      expect(again.items.map((i) => i.action)).toEqual(["same", "same"]);
      const changed = (await check(token, { text: FILE(true, "      note: { type: longtext }\n"), mode: "update" }).expect(200)).body as BundleCheckView;
      expect(changed.items[0]).toEqual(expect.objectContaining({ action: "update", id: saved.items[0].id }));
      expect(changed.items[0].changes.length).toBeGreaterThan(0);
      expect(changed).toEqual((await imported({ text: FILE(true, "      note: { type: longtext }\n"), mode: "update" })).body);
      const copy = (await check(token, { text: FILE(true), mode: "copy", acronym: "check_tasks_copy" }).expect(200)).body as BundleCheckView;
      expect(copy.items[0]).toEqual(expect.objectContaining({ action: "create", acronym: "check_tasks_copy" }));
    });

    it("says what the saved data doesn't allow, in counts, never an item's key or value", async () => {
      const app = await db.client.app.findFirstOrThrow({ where: { acronym: "check_tasks" } });
      const secret = "Pay the notary 4711 EUR";
      await agent.post(`/api/apps/${app.appId}/pages/task`).send({ values: { title: secret } }).expect(201);
      const before = await counts();
      const refused = (await check(token, { text: FILE(false), mode: "update" }).expect(200)).body as BundleCheckView;
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused)).toMatch(/1 item/);
      expect(JSON.stringify(refused)).not.toContain(secret);
      expect(JSON.stringify(refused)).not.toContain("4711");
      expect(refused).toEqual((await imported({ text: FILE(false), mode: "update" })).body);
      await agent.post("/api/bundles").send({ text: FILE(false), mode: "update" }).expect(400);
      expect(await counts()).toEqual(before);
    });

    // M82-S3: generated files: malformed, deeply nested, many documents, large; never a 500, always within the limits
    it("never fails on what it is sent: generated files are a 200 or a 400, never a 500, and save nothing", async () => {
      const before = await counts();
      const line = fc.oneof(
        fc.string({ maxLength: 60 }),
        fc.constantFrom("app:", "types:", "pipelines:", "  - id: x", "    type: data.read", "---", "steps: [", "{{", "&a *a", "!!binary x", ": :"),
      );
      const file = fc.oneof(
        fc.array(line, { maxLength: 40 }).map((lines) => lines.join("\n")),
        fc.integer({ min: 1, max: 60 }).map((depth) => `${"a:\n".repeat(1)}${Array.from({ length: depth }, (_, i) => `${"  ".repeat(i + 1)}k${i}:`).join("\n")} x`),
        fc.integer({ min: 1, max: 40 }).map((n) => Array.from({ length: n }, (_, i) => `title: P${i}\nsteps: []`).join("\n---\n")),
        fc.constantFrom(FILE(true).replace("tidy:", "9bad:"), FILE(true).replace("key: title", "key: nothing"), `[${"[".repeat(500)}`),
      );
      await fc.assert(
        fc.asyncProperty(file, fc.constantFrom(undefined, "update", "copy"), async (text, mode) => {
          const answer = await check(token, { text: text || " ", ...(mode ? { mode } : {}) });
          expect([200, 400]).toContain(answer.status);
        }),
        { numRuns: 120 },
      );
      await check(token, { text: "x".repeat(500_001) }).expect((r) => expect([400, 413]).toContain(r.status));
      expect(await counts()).toEqual(before);
    });

    it("is a tool in MCP with Design, and refused without it", async () => {
      const answer = await tool(token, "check", { text: FILE(true) });
      expect(answer.isError).toBeUndefined();
      expect(answer.structuredContent).toEqual(expect.objectContaining({ ok: true }));
      expect((await tool(token, "check", { text: FILE(true), acronym: "x_y" })).isError).toBe(true);

      const reader = await make("check reader", false, [{ appId, typeId: noteType, read: true }]);
      await check(reader, { text: FILE(true) }).expect(404);
      expect((await tool(reader, "check", { text: FILE(true) })).content[0].text).toBe("No such tool");
      await check(token, { text: "" }).expect(400);
      await check(token, { text: FILE(true), extra: 1 }).expect(400);
    });
  });
});
