import { KeyRing, seal, sealIntegration } from "@realentity/storm-crypto";
import { createPrismaConnection, Integrations, type PrismaConnection } from "@realentity/storm-db";
import { JobQueue } from "@realentity/storm-queue";
import { type SelfCheckResult } from "@realentity/storm-shared";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { GoogleConnection } from "../src/google/google-connection";
import { type SelfCheckConnections } from "../src/health/connection-checks";
import { SelfCheck } from "../src/health/self-check";
import { ImapSmtpConnector } from "../src/mail/imap-smtp-connector";
import { addEmailAccount, APP_PASSWORD, startMailServer, type TestMailServer } from "./support/greenmail";

/** A made-up Telegram: getMe and getWebhookInfo, as the test sets them. */
function telegram(webhook: { url: string; last_error_date?: number; last_error_message?: string }, refuse = false): typeof fetch {
  return async (input) => {
    const method = (input instanceof Request ? input.url : input.toString()).split("/").pop();
    if (refuse) return Response.json({ ok: false, description: "Unauthorized" }, { status: 401 });
    if (method === "getMe") return Response.json({ ok: true, result: { id: 1, is_bot: true, username: "storm_test_bot" } });
    if (method === "getWebhookInfo") return Response.json({ ok: true, result: { pending_update_count: 0, ...webhook } });
    return Response.json({ ok: false, description: `not ${method}` }, { status: 400 });
  };
}

/** A made-up Google token endpoint: a refresh that works, or one it refuses (invalid_grant). */
function googleToken(refuse: boolean): typeof fetch {
  return () =>
    Promise.resolve(
      refuse
        ? Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 })
        : Response.json({ access_token: "made-up-access", expires_in: 3600, scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/drive.readonly" }),
    );
}

// M79-T2: the self-check's connections, against stand-ins: a made-up Claude and model server, Telegram and Google, the
// test mail server (GreenMail) and the test database as a database credential. Each test looks at its own rows (the
// database is shared with the other files).
describe("the self-check of the connections", () => {
  let db: PrismaConnection;
  let queue: JobQueue;
  let mail: TestMailServer;
  let userId: string;
  const keys = KeyRing.fromEnv(process.env);
  const tag = randomUUID().slice(0, 8);

  beforeAll(async () => {
    db = createPrismaConnection();
    queue = await JobQueue.start({ connectionString: process.env.DATABASE_URL!, role: "worker" });
    mail = await startMailServer();
    userId = (await db.client.user.create({ data: { email: `self-check-${tag}@storm.test` } })).userId;
  });

  afterEach(async () => {
    await db.client.healthCheck.deleteMany({ where: { source: "SELF" } });
    await db.client.integration.deleteMany({ where: { userId } });
    await db.client.userSetting.deleteMany({ where: { userId } });
    await db.client.googleAccount.deleteMany({ where: { userId } });
    await db.client.emailAccount.deleteMany({ where: { userId } });
    await db.client.credential.deleteMany({ where: { userId } });
  });

  afterAll(async () => {
    await db.client.user.delete({ where: { userId } });
    await mail.stop();
    await queue.stop();
    await db.close();
  });

  const integration = async (
    kind: "CLAUDE" | "OPENAI_COMPATIBLE" | "TELEGRAM" | "TELEGRAM_APP_BOT",
    name: string,
    secret: string,
    config: Record<string, string | string[]> = {},
  ) => {
    const integrationId = randomUUID();
    await db.client.integration.create({ data: { integrationId, userId, kind, name, config, ...sealIntegration(keys, integrationId, secret) } });
    return integrationId;
  };
  const run = async (deps: Partial<SelfCheckConnections> = {}, timeoutMs?: number) => {
    const connections: SelfCheckConnections = {
      integrations: new Integrations(db.client, keys, 0),
      google: new GoogleConnection(db.client, keys, { clientId: "made-up-client", clientSecret: "made-up-secret", fetch: googleToken(false) }),
      mail: new ImapSmtpConnector(db.client, keys),
      claudeModels: () => Promise.resolve(["claude-haiku-5-5", "claude-sonnet-5-5"]),
      serverModels: () => Promise.resolve(["llama3.3", "nomic-embed-text"]),
      telegramFetch: telegram({ url: "" }),
      ...deps,
    };
    const folders = { artifactsDir: tmpdir(), documentsDir: tmpdir() };
    return new SelfCheck(db.client, keys, queue, folders, { version: "9.9.9", systemSchedules: [], connections, ...(timeoutMs ? { timeoutMs } : {}) }).run();
  };
  const row = (results: SelfCheckResult[], name: string) => {
    const found = results.find((r) => r.name === name);
    if (!found) throw new Error(`no row "${name}" in ${results.map((r) => r.name).join(", ")}`);
    return found;
  };

  it("a model's key that works lists its models; a default model it doesn't offer is worth a look", async () => {
    const claude = `Claude ${tag}`;
    await integration("CLAUDE", claude, "sk-ant-made-up-key");
    expect(row(await run(), `Model: ${claude}`)).toEqual({ name: `Model: ${claude}`, level: "ok", detail: "The key works: 2 models offered" });

    await db.client.userSetting.create({ data: { userId, defaultModel: "claude-opus-5-5" } });
    const chosen = row(await run(), `Model: ${claude}`);
    expect(chosen).toMatchObject({ level: "warning", detail: "It doesn't offer the default model claude-opus-5-5" });
    expect(chosen.advice).toContain("Settings → AI");
  });

  it("a service that doesn't answer in time fails on its own, the other checks go on", async () => {
    const claude = `Claude ${tag}`;
    await integration("CLAUDE", claude, "sk-ant-made-up-key");
    const results = await run({ claudeModels: () => new Promise<string[]>(() => undefined) }, 1_500);
    expect(row(results, `Model: ${claude}`)).toMatchObject({ level: "failed", detail: "The check failed: didn't answer in 2 s" });
    expect(row(results, "Version and database").level).toBe("ok");
  });

  it("a key the model's service refuses fails, never showing the key", async () => {
    const claude = `Claude ${tag}`;
    await integration("CLAUDE", claude, "sk-ant-made-up-key");
    const refused = row(await run({ claudeModels: () => Promise.reject(new Error("Claude refused the key (401)")) }), `Model: ${claude}`);
    expect(refused).toMatchObject({ level: "failed", detail: "Claude refused the key (401)" });
    expect(refused.advice).toContain(`Settings → AI → ${claude}`);
    expect(JSON.stringify(refused)).not.toContain("sk-ant-made-up-key");
  });

  it("a model server is asked with its address and key; its embeddings model missing is worth a look", async () => {
    const server = `Ollama ${tag}`;
    const asked: { baseUrl: string; apiKey?: string }[] = [];
    const serverId = await integration("OPENAI_COMPATIBLE", server, "made-up-server-key", { baseUrl: "http://models.test/v1" });
    const serverModels = (s: { baseUrl: string; apiKey?: string }) => (asked.push(s), Promise.resolve(["llama3.3"]));
    expect(row(await run({ serverModels }), `Model: ${server}`)).toMatchObject({ level: "ok", detail: "The key works: 1 model offered" });
    expect(asked).toEqual([{ baseUrl: "http://models.test/v1", apiKey: "made-up-server-key" }]);

    await db.client.userSetting.create({ data: { userId, embeddingsIntegrationId: serverId, embeddingsModel: "nomic-embed-text", defaultModel: `openai:${serverId}:llama3.3` } });
    expect(row(await run({ serverModels }), `Model: ${server}`)).toMatchObject({ level: "warning", detail: "It doesn't offer the embeddings model nomic-embed-text" });
  });

  it("the Storm bot: its token, the webhook pointing at Storm, and Telegram's recent failure to deliver", async () => {
    await integration("TELEGRAM", "Telegram", "123:made-up-bot-token", { chatId: "42", webhookUrl: "https://storm.example/api/hooks/telegram" });
    const mine = (results: SelfCheckResult[]) => results.filter((r) => r.name === "Telegram");

    const fine = mine(await run({ telegramFetch: telegram({ url: "https://storm.example/api/hooks/telegram" }) }));
    expect(fine).toEqual([{ name: "Telegram", level: "ok", detail: "@storm_test_bot: the token works; updates reach Storm" }]);

    const elsewhere = mine(await run({ telegramFetch: telegram({ url: "https://other.example/hook" }) }))[0];
    expect(elsewhere).toMatchObject({ level: "failed", detail: "@storm_test_bot: Telegram sends its updates to another address: commands and buttons don't reach Storm" });
    expect(elsewhere.detail).not.toContain("other.example");

    const lastError = Math.floor(Date.now() / 1000) - 600;
    const failing = mine(await run({ telegramFetch: telegram({ url: "https://storm.example/api/hooks/telegram", last_error_date: lastError, last_error_message: "Connection timed out" }) }))[0];
    expect(failing.level).toBe("warning");
    expect(failing.detail).toMatch(/^@storm_test_bot: Telegram couldn't deliver an update at .* UTC \(Connection timed out\)$/);

    const refused = mine(await run({ telegramFetch: telegram({ url: "" }, true) }))[0];
    expect(refused).toMatchObject({ level: "failed", detail: "Telegram refused the message (401: Unauthorized)" });
    expect(JSON.stringify(refused)).not.toContain("made-up-bot-token");
  });

  it("the Storm bot whose webhook Storm didn't register: Telegram's webhook says whether it has one", async () => {
    await integration("TELEGRAM", "Telegram", "123:made-up-bot-token", { chatId: "42" });
    const mine = (results: SelfCheckResult[]) => results.filter((r) => r.name === "Telegram");

    const outside = mine(await run({ telegramFetch: telegram({ url: "https://hooks.example/telegram-made-up-path" }) }));
    expect(outside).toEqual([{ name: "Telegram", level: "ok", detail: "@storm_test_bot: the token works; Telegram sends its updates to a webhook registered outside Storm" }]);
    expect(JSON.stringify(outside)).not.toContain("made-up-path");

    const none = mine(await run({ telegramFetch: telegram({ url: "" }) }));
    expect(none).toEqual([{ name: "Telegram", level: "ok", detail: "@storm_test_bot: the token works; no webhook (commands and buttons off)" }]);

    const lastError = Math.floor(Date.now() / 1000) - 600;
    const failing = mine(await run({ telegramFetch: telegram({ url: "https://hooks.example/telegram-made-up-path", last_error_date: lastError, last_error_message: "Wrong response from the webhook: 502 Bad Gateway" }) }))[0];
    expect(failing.level).toBe("warning");
  });

  // M80-T5: an App bot has a row of its own, while it and the Storm bot are on.
  it("an App bot: its own row, its webhook at its own address; none while it or the Storm bot is off", async () => {
    const stormId = await integration("TELEGRAM", "Telegram", "123:made-up-bot-token", { chatId: "42" });
    const address = "https://storm.example/api/hooks/telegram/00000000-0000-4000-8000-0000000000b1";
    const botId = await integration("TELEGRAM_APP_BOT", "@memos_test_bot", "456:made-up-memos-token", { appIds: [], webhookUrl: address });
    const mine = (results: SelfCheckResult[]) => results.filter((r) => r.name === "Telegram: @memos_test_bot");

    expect(mine(await run({ telegramFetch: telegram({ url: address }) }))).toEqual([
      { name: "Telegram: @memos_test_bot", level: "ok", detail: "@storm_test_bot: the token works; updates reach Storm" },
    ]);
    expect(mine(await run({ telegramFetch: telegram({ url: "https://storm.example/api/hooks/telegram" }) }))[0]).toMatchObject({
      level: "failed",
      detail: expect.stringContaining("Telegram sends its updates to another address") as unknown,
    });
    const refused = mine(await run({ telegramFetch: telegram({ url: "" }, true) }))[0];
    expect(refused).toMatchObject({ level: "failed", advice: "Settings → Telegram → Bots for Apps: save @memos_test_bot's token again" });
    expect(JSON.stringify(refused)).not.toContain("made-up-memos-token");

    await db.client.integration.update({ where: { integrationId: botId }, data: { enabled: false } });
    expect(mine(await run({ telegramFetch: telegram({ url: address }) }))).toEqual([]);
    await db.client.integration.update({ where: { integrationId: botId }, data: { enabled: true } });
    await db.client.integration.update({ where: { integrationId: stormId }, data: { enabled: false } });
    expect(mine(await run({ telegramFetch: telegram({ url: address }) }))).toEqual([]);
  });

  it("a Google account whose token refreshes is fine; one Google refuses fails and needs reconnecting", async () => {
    const googleAccountId = randomUUID();
    const email = `ana-${tag}@google.test`;
    await db.client.googleAccount.create({ data: { googleAccountId, userId, isDefault: true, email, scopes: [], ...seal(keys, googleAccountId, "made-up-refresh") } });

    expect(row(await run(), `Google: ${email}`)).toEqual({ name: `Google: ${email}`, level: "ok", detail: "The token refreshes: 2 permissions" });

    const refusing = new GoogleConnection(db.client, keys, { clientId: "made-up-client", clientSecret: "made-up-secret", fetch: googleToken(true) });
    const refused = row(await run({ google: refusing }), `Google: ${email}`);
    expect(refused.level).toBe("failed");
    expect(refused.detail).toContain("invalid_grant");
    expect(refused.advice).toBe("Settings → Google: connect it again");
    expect(await db.client.googleAccount.findUniqueOrThrow({ where: { googleAccountId } })).toMatchObject({ status: "NEEDS_RECONNECT" });
  });

  it("an email account signs in to IMAP and SMTP, nothing sent; a refused password fails, never shown", async () => {
    // GreenMail's mailbox: me@storm.test, with its app password.
    const good = await addEmailAccount(db.client, userId, mail, { isDefault: true });
    const before = await db.client.emailAccount.findUniqueOrThrow({ where: { emailAccountId: good } });

    expect(row(await run(), "Email: me@storm.test")).toEqual({ name: "Email: me@storm.test", level: "ok", detail: "It signs in to IMAP and to SMTP" });
    // A check isn't a use.
    expect((await db.client.emailAccount.findUniqueOrThrow({ where: { emailAccountId: good } })).lastUsedAt).toEqual(before.lastUsedAt);

    await db.client.emailAccount.delete({ where: { emailAccountId: good } });
    await addEmailAccount(db.client, userId, mail, { address: "me@storm.test", password: "made-up-wrong-password", isDefault: true });
    const refused = row(await run(), "Email: me@storm.test");
    expect(refused.level).toBe("failed");
    expect(refused.advice).toContain("app password was refused");
    expect(JSON.stringify(refused)).not.toContain("made-up-wrong-password");
    expect(JSON.stringify(refused)).not.toContain(APP_PASSWORD);
  });

  it("a database credential connects read-only; a wrong password fails without it; a host it doesn't allow isn't tried", async () => {
    const url = new URL(process.env.DATABASE_URL!);
    const add = async (name: string, connection: string, allowedHosts = [url.hostname]) => {
      const credentialId = randomUUID();
      await db.client.credential.create({ data: { credentialId, userId, name, kind: "DATABASE", allowedHosts, ...seal(keys, credentialId, connection) } });
    };
    await add(`shop-${tag}`, url.href);
    expect(row(await run(), `Database: shop-${tag}`)).toEqual({ name: `Database: shop-${tag}`, level: "ok", detail: `It connects to ${url.hostname}, read-only` });

    const wrong = new URL(url.href);
    wrong.password = "made-up-wrong-password";
    await add(`wrong-${tag}`, wrong.href);
    const refused = row(await run(), `Database: wrong-${tag}`);
    expect(refused.level).toBe("failed");
    expect(JSON.stringify(refused)).not.toContain("made-up-wrong-password");

    await add(`elsewhere-${tag}`, url.href, ["db.example"]);
    expect(row(await run(), `Database: elsewhere-${tag}`)).toMatchObject({ level: "failed", detail: `Its host ${url.hostname} isn't one it allows` });
  });
});
