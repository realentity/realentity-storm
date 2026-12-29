import { SESSION_COOKIE } from "@realentity/storm-shared";
import { authenticator } from "otplib";
import request from "supertest";
import { createTestApp, TEST_PASSWORD, type TestApp } from "./support/test-app";

describe("auth", () => {
  let api: TestApp;

  beforeEach(async () => {
    api = await createTestApp();
  });

  afterEach(async () => {
    await api.close();
  });

  const http = () => request(api.http);
  const login = (body: object) => http().post("/api/auth/login").send(body);

  it("serves health without a session", async () => {
    await http().get("/api/health").expect(200, { status: "ok", worker: "unknown" });
  });

  // M3-E7: every route but health and login needs a session. The routes come from the running app, so a new
  // route is covered without being listed here (the WebSocket is covered in events.e2e-spec).
  it("rejects every other route without a session", async () => {
    // The hooks (M12) take no session: each call carries its own secret, and without it they answer 404.
    // M80: an App bot's too, with the Storm bot's secret.
    const HOOKS = ["POST /api/hooks/telegram", "POST /api/hooks/telegram/:botId", "POST /api/hooks/health", "POST /api/hooks/:webhookId"];
    // Google's way back (M14): the browser comes from accounts.google.com without the strict cookie; only a sign-in
    // started here (its one-time state) does anything.
    const GOOGLE = ["GET /api/google/callback"];
    const PUBLIC = ["GET /api/health", "POST /api/auth/login", ...HOOKS, ...GOOGLE];
    await http().post("/api/hooks/telegram").send({}).expect(404);
    await http().post("/api/hooks/telegram/4f6c2a1e-6c1b-4e0a-9a51-2f3c5d7e8a90").send({}).expect(404);
    await http().post("/api/hooks/health").send({}).expect(404);
    expect((await http().get("/api/google/callback?code=x&state=made-up").expect(302)).headers.location).toMatch(/^\/settings\/google\?google=the%20sign-in%20expired/);
    await http().post(`/api/hooks/${"A".repeat(43)}`).send({}).expect(404);
    const routes = registeredRoutes(api);
    expect(routes).toEqual(
      expect.arrayContaining([...PUBLIC, "GET /api/runs", "POST /api/proposals/:proposalId/approve", "PUT /api/kill-switch"]),
    );

    for (const route of routes.filter((r) => !PUBLIC.includes(r))) {
      const [method, path] = route.split(" ") as [string, string];
      const concrete = path.replace(/:version\b/, "1").replace(/:\w+/g, "4f6c2a1e-6c1b-4e0a-9a51-2f3c5d7e8a90");
      const response = await http()[method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete"](concrete);
      expect(`${route} → ${response.status}`).toBe(`${route} → 401`);
    }
  });

  it("signs in with password + TOTP and sets a strict, httpOnly session cookie", async () => {
    const response = await login({ password: TEST_PASSWORD, totp: authenticator.generate(api.totpSecret) }).expect(200);
    const cookie = ([] as string[]).concat(response.headers["set-cookie"] ?? []).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    expect(cookie).toBeDefined();
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(response.body).toMatchObject({ email: "me@storm.test" });
  });

  it("keeps the session until logout", async () => {
    const agent = await api.signedIn();
    await agent.get("/api/auth/session").expect(200);
    await agent.post("/api/auth/logout").expect(204);
    await agent.get("/api/auth/session").expect(401);
  });

  it("rejects a forged session cookie", async () => {
    await http().get("/api/auth/session").set("Cookie", `${SESSION_COOKIE}=forged`).expect(401);
  });

  // M1-S5
  it("rejects a wrong password", async () => {
    await login({ password: "wrong password", totp: authenticator.generate(api.totpSecret) }).expect(401);
  });

  it("rejects a wrong TOTP code", async () => {
    const code = authenticator.generate(api.totpSecret);
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, "0");
    await login({ password: TEST_PASSWORD, totp: wrong }).expect(401);
  });

  it("rejects a replayed TOTP code", async () => {
    const totp = authenticator.generate(api.totpSecret);
    await login({ password: TEST_PASSWORD, totp }).expect(200);
    await login({ password: TEST_PASSWORD, totp }).expect(401);
  });

  it("rate limits login attempts (brute force)", async () => {
    for (let i = 0; i < 5; i++) {
      await login({ password: "wrong", totp: "000000" }).expect(401);
    }
    await login({ password: TEST_PASSWORD, totp: authenticator.generate(api.totpSecret) }).expect(429);
  });

  it("validates the login body", async () => {
    await login({ password: TEST_PASSWORD, totp: "12" }).expect(400);
  });
});

describe("auth when not configured", () => {
  it("refuses login until pnpm auth:setup values are set", async () => {
    const api = await createTestApp({ configured: false });
    try {
      await request(api.http).post("/api/auth/login").send({ password: "anything", totp: "123456" }).expect(503);
    } finally {
      await api.close();
    }
  });
});

/** "METHOD /path" of every route the Express app serves. */
function registeredRoutes(api: TestApp): string[] {
  interface Layer {
    route?: { path: string; methods: Record<string, boolean> };
  }
  const express = api.app.getHttpAdapter().getInstance() as { router: { stack: Layer[] } };
  return express.router.stack.flatMap((layer) =>
    layer.route ? Object.keys(layer.route.methods).map((method) => `${method.toUpperCase()} ${layer.route!.path}`) : [],
  );
}
