import { KeyRing, openIntegration } from "@realentity/storm-crypto";
import { createPrismaConnection, Integrations, type PrismaConnection } from "@realentity/storm-db";
import { type PipelineDetailView, type TelegramAppBotSaved, type TelegramAppBotView, type TelegramConnectionSaved } from "@realentity/storm-shared";
import { authenticator } from "otplib";
import type request from "supertest";
import { AuthService } from "../src/auth/auth.service";
import { TELEGRAM_FETCH } from "../src/telegram/telegram-notices";
import { inApp } from "./support/in-app";
import { freeName } from "./support/names";
import { createTestApp, withTelegram, type TestApp } from "./support/test-app";

const STORM = `123456:${"s".repeat(35)}`;
const MEMOS = `223344:${"m".repeat(35)}`;
const PAPERS = `334455:${"p".repeat(35)}`;
const SECRET = "w".repeat(48);
const NAMES: Record<string, string> = { [STORM]: "storm_test_bot", [MEMOS]: "memos_test_bot", [PAPERS]: "papers_test_bot" };

const COMMAND = (title: string, command: string) => `
title: ${title}
trigger: { on: telegram.command, command: ${command}, description: "Keep one: /${command} text" }
steps:
  - id: tell
    type: notify.telegram
    with: { text: "{{trigger.text}}" }
`;
const MANUAL = (title: string) => `
title: ${title}
steps:
  - id: tell
    type: notify.telegram
    with: { text: "hi" }
`;

// M80-T1: the App bots of Settings → Telegram → Bots: stored, checked, registered, removed; the bot an App's messages use.
describe("M80: App bots", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let calls: { method: string; token: string; body: Record<string, unknown> }[];

  const code = () => {
    const auth: unknown = api.app.get(AuthService);
    (auth as { lastAcceptedTotp: string | null }).lastAcceptedTotp = null;
    return authenticator.generate(api.totpSecret);
  };
  const keys = () => KeyRing.fromEnv(process.env);

  /** A pipeline in a small App of its own: its id and its App's. */
  async function pipeline(source: string): Promise<{ pipelineId: string; appId: string }> {
    const made = (await agent.post("/api/pipelines").send(inApp(await freeName(db, source))).expect(201)).body as PipelineDetailView;
    const { appId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: made.pipelineId }, select: { appId: true } });
    return { pipelineId: made.pipelineId, appId };
  }
  const add = (body: Record<string, unknown>) => agent.post("/api/telegram/bots").send({ code: code(), ...body });

  beforeAll(async () => {
    const fakeFetch: typeof fetch = (input, init) => {
      const url = input as string;
      const method = url.split("/").pop()!;
      const token = url.split("/bot")[1]?.split("/")[0] ?? "";
      calls.push({ method, token, body: JSON.parse((init?.body as string) || "{}") as Record<string, unknown> });
      if (method === "getMe" && !NAMES[token]) return Promise.resolve(new Response(JSON.stringify({ ok: false, description: "Unauthorized" }), { status: 401 }));
      const result = method === "getMe" ? { username: NAMES[token] } : method === "sendMessage" ? { message_id: 7 } : true;
      return Promise.resolve(new Response(JSON.stringify({ ok: true, result })));
    };
    api = await createTestApp({ overrides: [{ provide: TELEGRAM_FETCH, useValue: fakeFetch }] });
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    calls = [];
    await db.client.integration.deleteMany({ where: { kind: { in: ["TELEGRAM", "TELEGRAM_APP_BOT"] } } });
    await db.client.userSetting.updateMany({ data: { hooksPublicUrl: null } });
    await withTelegram(api, { botToken: STORM, chatId: "4242", webhookSecret: SECRET });
  });

  afterAll(async () => {
    await db.client.integration.deleteMany({ where: { kind: { in: ["TELEGRAM", "TELEGRAM_APP_BOT"] } } });
    await db.client.userSetting.updateMany({ data: { hooksPublicUrl: null } });
    await db.close();
    await api.close();
  });

  it("is added with the code and a token that works, after the Storm bot; named by Telegram, its token sealed and never shown", async () => {
    const memos = await pipeline(COMMAND("Keep a memo", "memo_a"));
    await agent.post("/api/telegram/bots").send({ botToken: MEMOS }).expect(403);
    await add({}).expect(400);
    await add({ botToken: `999999:${"x".repeat(35)}` }).expect(400);

    await withTelegram(api, null);
    await add({ botToken: MEMOS }).expect(400);
    await withTelegram(api, { botToken: STORM, chatId: "4242", webhookSecret: SECRET });
    await add({ botToken: STORM }).expect(409);

    const saved = (await add({ botToken: MEMOS, appIds: [memos.appId], defaultPipelineId: memos.pipelineId }).expect(201)).body as TelegramAppBotSaved;
    expect(saved).toMatchObject({
      name: "@memos_test_bot",
      enabled: true,
      tokenHint: "…mmmm",
      apps: [{ appId: memos.appId }],
      defaultPipeline: { pipelineId: memos.pipelineId, name: "Keep a memo", command: "memo_a" },
      webhookUrl: null,
    });
    expect(JSON.stringify(saved)).not.toContain(MEMOS);
    const row = await db.client.integration.findUniqueOrThrow({ where: { integrationId: saved.botId } });
    expect(row.kind).toBe("TELEGRAM_APP_BOT");
    expect(openIntegration(keys(), row.integrationId, row as Parameters<typeof openIntegration>[2])).toBe(MEMOS);
    expect(row.secretHash).toBeNull();

    // The same bot twice, or the App bot's token as the Storm bot's: refused.
    await add({ botToken: MEMOS }).expect(409);
    await agent.put("/api/telegram/connection").send({ botToken: MEMOS, code: code() }).expect(409);

    const listed = (await agent.get("/api/telegram/bots").expect(200)).body as TelegramAppBotView[];
    expect(listed.map((b) => b.botId)).toEqual([saved.botId]);
  });

  it("an App is on one bot; the default is a pipeline of its Apps with a command", async () => {
    const memos = await pipeline(COMMAND("Keep a memo", "memo_b"));
    const papers = await pipeline(COMMAND("Keep a paper", "paper_b"));
    const plain = await pipeline(MANUAL("Say hi"));
    const first = (await add({ botToken: MEMOS, appIds: [memos.appId] }).expect(201)).body as TelegramAppBotSaved;

    expect(((await add({ botToken: PAPERS, appIds: [papers.appId, memos.appId] }).expect(409)).body as { message: string }).message).toContain("is already on @memos_test_bot");
    await add({ botToken: PAPERS, appIds: ["00000000-0000-4000-8000-000000000000"] }).expect(400);
    await add({ botToken: PAPERS, appIds: [papers.appId], defaultPipelineId: memos.pipelineId }).expect(400);
    await add({ botToken: PAPERS, appIds: [papers.appId, plain.appId], defaultPipelineId: plain.pipelineId }).expect(400);
    const second = (await add({ botToken: PAPERS, appIds: [papers.appId, plain.appId, papers.appId], defaultPipelineId: papers.pipelineId }).expect(201))
      .body as TelegramAppBotSaved;
    expect(second.apps.map((a) => a.appId)).toEqual([papers.appId, plain.appId]);

    // Moving an App: taken off one bot first. Its Apps changed so the default is no longer the bot's: refused.
    await agent.put(`/api/telegram/bots/${second.botId}`).send({ appIds: [memos.appId] }).expect(409);
    await agent.put(`/api/telegram/bots/${second.botId}`).send({ appIds: [plain.appId] }).expect(400);
    await agent.put(`/api/telegram/bots/${first.botId}`).send({ appIds: [] }).expect(200);
    const moved = (await agent.put(`/api/telegram/bots/${second.botId}`).send({ appIds: [memos.appId, papers.appId] }).expect(200)).body as TelegramAppBotSaved;
    expect(moved).toMatchObject({ apps: [{ appId: memos.appId }, { appId: papers.appId }], defaultPipeline: { pipelineId: papers.pipelineId } });

    // A new token needs the code; it is named again by Telegram.
    await agent.put(`/api/telegram/bots/${second.botId}`).send({ botToken: `445566:${"q".repeat(35)}` }).expect(403);
    // Another user's bot, or none: not found.
    await agent.put("/api/telegram/bots/00000000-0000-4000-8000-000000000000").send({ enabled: false }).expect(404);
  });

  it("is registered with the Storm bot's secret at its own address; a new secret registers it again", async () => {
    const memos = await pipeline(COMMAND("Keep a memo", "memo_c"));
    const bot = (await add({ botToken: MEMOS, appIds: [memos.appId] }).expect(201)).body as TelegramAppBotSaved;

    await agent.put(`/api/telegram/bots/${bot.botId}`).send({ register: { secret: SECRET } }).expect(403);
    await agent.put(`/api/telegram/bots/${bot.botId}`).send({ register: { secret: "x".repeat(48) }, code: code() }).expect(400);
    // Neither the Storm bot's address nor the hooks address: nowhere to register.
    await agent.put(`/api/telegram/bots/${bot.botId}`).send({ register: { secret: SECRET }, code: code() }).expect(400);

    await agent.put("/api/settings").send({ hooksPublicUrl: "https://hooks.test/hooks" }).expect(200);
    const registered = (await agent.put(`/api/telegram/bots/${bot.botId}`).send({ register: { secret: SECRET }, code: code() }).expect(200))
      .body as TelegramAppBotSaved;
    expect(registered).toMatchObject({ registered: { ok: true, error: null }, webhookUrl: `https://hooks.test/hooks/telegram/${bot.botId}` });
    expect(calls.find((c) => c.method === "setWebhook")).toMatchObject({
      token: MEMOS,
      body: { url: `https://hooks.test/hooks/telegram/${bot.botId}`, secret_token: SECRET },
    });

    // The Storm bot registered at a gateway: an App bot's default address follows it.
    const other = await pipeline(COMMAND("Keep a paper", "paper_c"));
    await agent
      .put("/api/telegram/connection")
      .send({ webhook: { secret: "paste", value: SECRET }, register: "https://gateway.test/storm/telegram", code: code() })
      .expect(200);
    const papers = (await add({ botToken: PAPERS, appIds: [other.appId], register: { secret: SECRET } }).expect(201)).body as TelegramAppBotSaved;
    expect(papers.webhookUrl).toBe(`https://gateway.test/storm/telegram/${papers.botId}`);

    // A new secret for the Storm bot: both App bots registered again with it, where they were.
    calls = [];
    const changed = (await agent.put("/api/telegram/connection").send({ webhook: { secret: "generate" }, code: code() }).expect(200)).body as TelegramConnectionSaved;
    expect(changed.reregistered).toEqual([
      { bot: "@memos_test_bot", ok: true, error: null },
      { bot: "@papers_test_bot", ok: true, error: null },
    ]);
    expect(calls.filter((c) => c.method === "setWebhook").map((c) => [c.token, c.body.url, c.body.secret_token])).toEqual([
      [MEMOS, `https://hooks.test/hooks/telegram/${bot.botId}`, changed.webhookSecret],
      [PAPERS, `https://gateway.test/storm/telegram/${papers.botId}`, changed.webhookSecret],
    ]);
  });

  it("tests, switches off and removes: removed, Telegram stops posting and its Apps can go on another bot", async () => {
    const memos = await pipeline(COMMAND("Keep a memo", "memo_d"));
    await agent.put("/api/settings").send({ hooksPublicUrl: "https://hooks.test/hooks" }).expect(200);
    const bot = (await add({ botToken: MEMOS, appIds: [memos.appId], register: { secret: SECRET } }).expect(201)).body as TelegramAppBotSaved;

    expect((await agent.post(`/api/telegram/bots/${bot.botId}/test`).expect(200)).body).toEqual({ ok: true, bot: "@memos_test_bot", error: null });
    expect(calls.find((c) => c.method === "sendMessage")).toMatchObject({ token: MEMOS, body: { chat_id: "4242" } });

    expect((await agent.put(`/api/telegram/bots/${bot.botId}`).send({ enabled: false }).expect(200)).body).toMatchObject({ enabled: false });

    calls = [];
    await agent.delete(`/api/telegram/bots/${bot.botId}`).expect(204);
    expect(calls.find((c) => c.method === "deleteWebhook")).toMatchObject({ token: MEMOS });
    expect(await db.client.integration.count({ where: { kind: "TELEGRAM_APP_BOT" } })).toBe(0);
    await add({ botToken: PAPERS, appIds: [memos.appId] }).expect(201);
  });

  it("an App's messages go through its bot while it and the Storm bot are on; else the Storm bot's, or nothing", async () => {
    const memos = await pipeline(COMMAND("Keep a memo", "memo_e"));
    const other = await pipeline(MANUAL("Say hi"));
    const bot = (await add({ botToken: MEMOS, appIds: [memos.appId] }).expect(201)).body as TelegramAppBotSaved;
    const integrations = api.app.get(Integrations);
    const forOf = async (appId: string | null) => {
      integrations.forget();
      return integrations.telegramFor(appId);
    };

    expect(await forOf(memos.appId)).toEqual({ botToken: MEMOS, chatId: "4242", botId: bot.botId });
    expect(await forOf(other.appId)).toEqual({ botToken: STORM, chatId: "4242", botId: null });
    expect(await forOf(null)).toEqual({ botToken: STORM, chatId: "4242", botId: null });
    expect(await integrations.telegramBot(bot.botId)).toEqual({ botToken: MEMOS, chatId: "4242" });

    await agent.put(`/api/telegram/bots/${bot.botId}`).send({ enabled: false }).expect(200);
    expect(await forOf(memos.appId)).toEqual({ botToken: STORM, chatId: "4242", botId: null });
    expect(await integrations.telegramBot(bot.botId)).toEqual({});

    await agent.put(`/api/telegram/bots/${bot.botId}`).send({ enabled: true }).expect(200);
    await agent.put("/api/telegram/connection").send({ enabled: false }).expect(200);
    expect(await forOf(memos.appId)).toEqual({});
  });
});
