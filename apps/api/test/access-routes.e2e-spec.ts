import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AccessTokenMadeView } from "@realentity/storm-shared";
import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { ModulesContainer } from "@nestjs/core";
import { authenticator } from "otplib";
import request from "supertest";
import { forgetCode } from "./support/access";
import { IS_PUBLIC, IS_TOKEN_ROUTE } from "../src/auth/public.decorator";
import { ACCESS_LIMITS } from "../src/auth/token-gate.service";
import { createTestApp, type TestApp } from "./support/test-app";

interface Route {
  method: string;
  path: string;
  kind: "public" | "token" | "session";
}

/** Every route of every controller, as Nest has it: its method, its full path and its kind (by the guard's metadata). */
function routesOf(api: TestApp): Route[] {
  const routes: Route[] = [];
  const join = (...parts: string[]) => `/${parts.map((part) => part.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/")}`;
  for (const module of api.app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype as (new (...args: never[]) => object) | null;
      if (!controller) continue;
      const base = Reflect.getMetadata(PATH_METADATA, controller) as string | string[] | undefined;
      const prototype = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(prototype)) {
        const handler = prototype[name];
        if (name === "constructor" || typeof handler !== "function") continue;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
        const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
        if (path === undefined || method === undefined) continue;
        const flag = (key: string) => Reflect.getMetadata(key, handler) === true || Reflect.getMetadata(key, controller) === true;
        const kind = flag(IS_TOKEN_ROUTE) ? "token" : flag(IS_PUBLIC) ? "public" : "session";
        for (const b of [base ?? ""].flat()) for (const p of [path].flat()) routes.push({ method: RequestMethod[method], path: join("api", b, p), kind });
      }
    }
  }
  return routes.sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
}

/** A path with made-up values in its parameters: the guard runs before anything reads them. */
const filled = (path: string) => path.replace(/:[A-Za-z]+/g, "00000000-0000-4000-8000-000000000000").replace(/\*[A-Za-z]*/g, "x");

const call = (api: TestApp, route: Route) => {
  const target = request(api.http);
  const path = filled(route.path);
  switch (route.method) {
    case "GET":
      return target.get(path);
    case "POST":
      return target.post(path);
    case "PUT":
      return target.put(path);
    case "PATCH":
      return target.patch(path);
    case "DELETE":
      return target.delete(path);
    default:
      throw new Error(`a route with method ${route.method}: add it here`);
  }
};

/**
 * The routes that take neither the session nor a token: each checks what it takes itself (a password, a signature, a
 * webhook token). A new one here is a decision: this list is changed with it, on purpose.
 */
const PUBLIC_ROUTES = [
  "POST /api/auth/login",
  "GET /api/health",
  // Google's answer after you sign in there (M50): it checks its own state value.
  "GET /api/google/callback",
];

/** The public API's routes: the only ones a token reaches. */
const TOKEN_ROUTES = [
  "GET /api/v1/token",
  "GET /api/v1/openapi.json",
  "GET /api/v1/apps",
  "GET /api/v1/apps/:app/types",
  "GET /api/v1/apps/:app/types/:type/items",
  "GET /api/v1/apps/:app/types/:type/items/:key",
  "POST /api/v1/apps/:app/types/:type/items",
  "PATCH /api/v1/apps/:app/types/:type/items/:key",
  "DELETE /api/v1/apps/:app/types/:type/items/:key",
  "POST /api/v1/apps/:app/pipelines/:pipeline/runs",
  "GET /api/v1/runs/:runId",
  // M82: the design tools, with the Design right
  "GET /api/v1/design/steps",
  "GET /api/v1/design/steps/:type",
  "GET /api/v1/design/formats",
  "GET /api/v1/design/formats/:part",
  "GET /api/v1/design/guide",
  "GET /api/v1/design/examples",
  "GET /api/v1/design/examples/:id",
  "POST /api/v1/design/check",
  "POST /api/mcp",
  "GET /api/mcp",
];

// M81-S2: the route sweep
describe("every route's kind", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let token: string;
  let routes: Route[];

  beforeAll(async () => {
    api = await createTestApp({
      overrides: [{ provide: ACCESS_LIMITS, useValue: { failuresPerAddress: 100_000, failureWindowMs: 60_000, blockMs: 60_000, callsPerTokenPerMinute: 100_000, logDays: 30 } }],
    });
    agent = await api.signedIn();
    db = createPrismaConnection();
    forgetCode(api);
    token = ((await agent.post("/api/access-tokens").send({ name: "Sweep", code: authenticator.generate(api.totpSecret), grants: [] }).expect(201)).body as AccessTokenMadeView)
      .token;
    routes = routesOf(api);
  });

  afterAll(async () => {
    await db.client.accessToken.deleteMany({ where: { name: "Sweep" } });
    await db.close();
    await api.close();
  });

  it("finds the routes", () => {
    expect(routes.length).toBeGreaterThan(100);
  });

  it("has only the public routes decided on", () => {
    const publicOnes = routes.filter((r) => r.kind === "public").map((r) => `${r.method} ${r.path}`);
    const hooks = publicOnes.filter((r) => /^[A-Z]+ \/api\/hooks\//.test(r));
    expect(publicOnes.filter((r) => !hooks.includes(r)).sort()).toEqual([...PUBLIC_ROUTES].sort());
    // The hooks (Telegram, webhooks, the host's health reports) are public, each with its own secret: only under /api/hooks.
    expect(hooks.length).toBeGreaterThan(0);
  });

  it("has only the public API's routes as token routes, all under /api/v1 or /api/mcp", () => {
    const tokenOnes = routes.filter((r) => r.kind === "token").map((r) => `${r.method} ${r.path}`);
    expect(tokenOnes.sort()).toEqual([...TOKEN_ROUTES].sort());
    for (const route of routes) expect(/^\/api\/(v1|mcp)(\/|$)/.test(route.path)).toBe(route.kind === "token");
  });

  it("refuses a valid token on every session route, with the session cookie or without", async () => {
    const sessionRoutes = routes.filter((r) => r.kind === "session");
    for (const route of sessionRoutes) {
      const alone = await call(api, route).set("Authorization", `Bearer ${token}`);
      expect([route.method, route.path, alone.status]).toEqual([route.method, route.path, 401]);
    }
    // With the cookie too: the token makes it a 401 (a sample, the cookie agent is slow on hundreds).
    for (const route of sessionRoutes.filter((r) => r.method === "GET").slice(0, 40)) {
      const both = await agent.get(filled(route.path)).set("Authorization", `Bearer ${token}`);
      expect([route.path, both.status]).toEqual([route.path, 401]);
    }
  });

  it("refuses the session cookie on every token route", async () => {
    for (const route of routes.filter((r) => r.kind === "token")) {
      const path = filled(route.path);
      const method = route.method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete";
      const answer = await agent[method](path);
      expect([route.path, answer.status]).toEqual([route.path, 401]);
    }
  });
});
