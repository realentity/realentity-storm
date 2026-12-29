import { open, type KeyRing } from "@realentity/storm-crypto";
import { ANY_OWNER, credentials, emailAccounts, googleAccounts, type Integrations, type OpenIntegration, type PrismaClient } from "@realentity/storm-db";
import { claudeModelIds, OpenAiApi } from "@realentity/storm-llm";
import { databaseHost, hostMatches, ReadFailure, telegramBotName, telegramWebhookInfo, type SelfCheckResult } from "@realentity/storm-shared";
import { GoogleNeedsMe, type GoogleConnection } from "../google/google-connection";
import { type ImapSmtpConnector } from "../mail/imap-smtp-connector";
import { pingDatabase } from "../steps/db-step";

/** One check: its rows, or what it throws becomes one failed row under `name`. */
export interface Check {
  name: string;
  run: (now: Date) => Promise<SelfCheckResult[]>;
}

/** Telegram's last failure to deliver an update, this recent, is worth a look. */
export const TELEGRAM_ERROR_HOURS = 24;

/** What the connection checks reach the outside with; tests give stand-ins. */
export interface SelfCheckConnections {
  integrations: Integrations;
  google: Pick<GoogleConnection, "verify">;
  mail: Pick<ImapSmtpConnector, "verify">;
  telegramFetch?: typeof fetch;
  claudeModels?: (apiKey: string, timeoutMs: number) => Promise<string[]>;
  serverModels?: (server: { baseUrl: string; apiKey?: string }, timeoutMs: number) => Promise<string[]>;
  pingDatabase?: (connectionString: string, timeoutMs: number) => Promise<void>;
}

const OPENAI_MODEL = /^openai:([0-9a-f-]{36}):(.+)$/i;

/**
 * M79-T2 (notes: self-check): each connection Storm has, against the real service: the models (their lists, no
 * tokens), the Storm bot (its token, its webhook), each Google account (a refresh), each email account (a sign-in to IMAP
 * and SMTP, nothing read or sent) and each database credential (`SELECT 1`). One check per thing, each with its own
 * time limit; only those set up. Names only in a row: an account's address, a credential's or a server's name.
 */
export async function connectionChecks(prisma: PrismaClient, keys: KeyRing, deps: SelfCheckConnections, timeoutMs: number): Promise<Check[]> {
  const checks: Check[] = [];
  for (const { userId } of await prisma.user.findMany({ select: { userId: true }, orderBy: { dateCreated: "asc" } })) {
    const integrations = await deps.integrations.of(userId);
    const setting = await prisma.userSetting.findUnique({ where: { userId }, select: { defaultModel: true, embeddingsIntegrationId: true, embeddingsModel: true } });
    const models = integrations.filter((i) => i.enabled && (i.kind === "CLAUDE" || i.kind === "OPENAI_COMPATIBLE"));
    if (models.length === 0) checks.push({ name: "Models", run: () => Promise.resolve([noModel()]) });
    for (const integration of models) {
      checks.push({ name: `Model: ${integration.name}`, run: () => modelCheck(integration, setting, deps, timeoutMs) });
    }
    const bot = integrations.find((i) => i.kind === "TELEGRAM" && i.enabled);
    if (bot) checks.push({ name: "Telegram", run: (now) => telegramCheck(bot, deps.telegramFetch ?? fetch, now) });
    // M80: each App bot that is on, while the Storm bot is (its chat and secret are the Storm bot's): its own row.
    if (bot)
      for (const appBot of integrations.filter((i) => i.kind === "TELEGRAM_APP_BOT" && i.enabled)) {
        const name = `Telegram: ${appBot.name}`;
        checks.push({ name, run: (now) => appBotCheck(name, appBot, deps.telegramFetch ?? fetch, now) });
      }
  }
  for (const account of await googleAccounts.list(prisma, ANY_OWNER, { orderBy: { email: "asc" } })) {
    const name = `Google: ${account.email}`;
    checks.push({ name, run: () => googleCheck(name, deps, account) });
  }
  for (const account of await emailAccounts.list(prisma, ANY_OWNER, { orderBy: { address: "asc" } })) {
    const name = `Email: ${account.address}`;
    checks.push({ name, run: () => emailCheck(name, deps, account) });
  }
  for (const row of await credentials.list(prisma, ANY_OWNER, { where: { kind: "DATABASE" }, orderBy: { name: "asc" } })) {
    const name = `Database: ${row.name}`;
    checks.push({ name, run: () => databaseCheck(name, keys, deps, row, timeoutMs) });
  }
  return checks;
}

function noModel(): SelfCheckResult {
  return { name: "Models", level: "warning", detail: "No model is set up or on: the LLM steps, the builder and the chat can't answer", advice: "Settings → AI: add Claude's key or a model server" };
}

async function modelCheck(
  integration: OpenIntegration,
  setting: { defaultModel: string | null; embeddingsIntegrationId: string | null; embeddingsModel: string | null } | null,
  deps: SelfCheckConnections,
  timeoutMs: number,
): Promise<SelfCheckResult[]> {
  const name = `Model: ${integration.name}`;
  const fix = `Settings → AI → ${integration.name}: check its ${integration.kind === "CLAUDE" ? "key" : "address and key"}, then Test`;
  let offered: string[];
  try {
    if (integration.kind === "CLAUDE") {
      if (!integration.secret) return [{ name, level: "failed", detail: "No key saved", advice: fix }];
      offered = await (deps.claudeModels ?? claudeModelIds)(integration.secret, timeoutMs);
    } else {
      if (!integration.baseUrl) return [{ name, level: "failed", detail: "No address saved", advice: fix }];
      const server = { baseUrl: integration.baseUrl, ...(integration.secret ? { apiKey: integration.secret } : {}) };
      offered = await (deps.serverModels ?? ((s, ms) => new OpenAiApi({ ...s, timeoutMs: ms }).models()))(server, timeoutMs);
    }
  } catch (error) {
    return [{ name, level: "failed", detail: messageOf(error), advice: fix }];
  }
  // The models chosen in Settings that it no longer offers.
  const missing: string[] = [];
  const chosen = setting?.defaultModel ?? null;
  if (chosen) {
    const own = integration.kind === "CLAUDE" ? (chosen.startsWith("claude-") ? chosen : null) : (OPENAI_MODEL.exec(chosen)?.[1] === integration.integrationId ? OPENAI_MODEL.exec(chosen)![2] : null);
    if (own && !offered.includes(own)) missing.push(`the default model ${own}`);
  }
  if (setting?.embeddingsIntegrationId === integration.integrationId && setting.embeddingsModel && !offered.includes(setting.embeddingsModel)) {
    missing.push(`the embeddings model ${setting.embeddingsModel}`);
  }
  if (missing.length > 0) {
    return [{ name, level: "warning", detail: `It doesn't offer ${missing.join(" or ")}`, advice: "Settings → AI: choose a model it offers" }];
  }
  return [{ name, level: "ok", detail: `The key works: ${offered.length} model${offered.length === 1 ? "" : "s"} offered` }];
}

async function telegramCheck(bot: OpenIntegration, send: typeof fetch, now: Date): Promise<SelfCheckResult[]> {
  const fix = "Settings → Telegram: save the bot again (its token, your chat id, the address)";
  const chatId = typeof bot.config.chatId === "string" ? bot.config.chatId : null;
  if (!bot.secret || !chatId) return [{ name: "Telegram", level: "warning", detail: "The bot is on but not set up: its token or your chat id is missing", advice: fix }];
  return botCheck("Telegram", bot.secret, typeof bot.config.webhookUrl === "string" ? bot.config.webhookUrl : null, fix, send, now);
}

/** M80: an App bot (Settings → Telegram → Bots for Apps): its token, and its webhook at its own address. */
async function appBotCheck(name: string, bot: OpenIntegration, send: typeof fetch, now: Date): Promise<SelfCheckResult[]> {
  const fix = `Settings → Telegram → Bots for Apps: save ${bot.name}'s token again`;
  if (!bot.secret) return [{ name, level: "warning", detail: "The bot is on but has no token", advice: fix }];
  return botCheck(name, bot.secret, typeof bot.config.webhookUrl === "string" ? bot.config.webhookUrl : null, fix, send, now);
}

/** A bot's token (getMe) and where Telegram sends its updates, against where Storm registered them. */
async function botCheck(name: string, token: string, expected: string | null, fix: string, send: typeof fetch, now: Date): Promise<SelfCheckResult[]> {
  let botName: string;
  try {
    botName = await telegramBotName(token, send);
  } catch (error) {
    return [{ name, level: "failed", detail: messageOf(error), advice: fix }];
  }
  const info = await telegramWebhookInfo(token, send);
  if (expected && info.url !== expected) {
    return [
      {
        name,
        level: "failed",
        detail: `${botName}: Telegram sends its updates ${info.url ? "to another address" : "nowhere (no webhook)"}: commands and buttons don't reach Storm`,
        advice: "Settings → Telegram: register the webhook again",
      },
    ];
  }
  if (info.lastErrorAt && now.getTime() - info.lastErrorAt.getTime() < TELEGRAM_ERROR_HOURS * 3_600_000) {
    return [
      {
        name,
        level: "warning",
        detail: `${botName}: Telegram couldn't deliver an update at ${info.lastErrorAt.toISOString().slice(0, 16).replace("T", " ")} UTC (${info.lastError ?? "no reason given"})${info.pendingUpdates ? `; ${info.pendingUpdates} waiting` : ""}`,
        advice: "Storm must be reachable from the internet at the webhook's address (docs/self-hosting.md)",
      },
    ];
  }
  // A webhook Storm didn't register (a gateway's deploy did, say) is Telegram's to report: its address isn't shown,
  // since it may hold a secret path.
  const detail = expected
    ? "updates reach Storm"
    : info.url
      ? "Telegram sends its updates to a webhook registered outside Storm"
      : "no webhook (commands and buttons off)";
  return [{ name, level: "ok", detail: `${botName}: the token works; ${detail}` }];
}

async function googleCheck(name: string, deps: SelfCheckConnections, account: { googleAccountId: string; userId: string }): Promise<SelfCheckResult[]> {
  try {
    const { scopes } = await deps.google.verify({ userId: account.userId, account: account.googleAccountId });
    return [{ name, level: "ok", detail: `The token refreshes: ${scopes.length} permission${scopes.length === 1 ? "" : "s"}` }];
  } catch (error) {
    const reconnect = error instanceof GoogleNeedsMe;
    return [
      {
        name,
        level: "failed",
        detail: messageOf(error),
        advice: reconnect ? "Settings → Google: connect it again" : "Settings → Google: check the OAuth client, then connect the account again",
      },
    ];
  }
}

async function emailCheck(name: string, deps: SelfCheckConnections, account: { emailAccountId: string; userId: string }): Promise<SelfCheckResult[]> {
  try {
    await deps.mail.verify({ userId: account.userId, account: account.emailAccountId });
    return [{ name, level: "ok", detail: "It signs in to IMAP and to SMTP" }];
  } catch (error) {
    const refused = error instanceof ReadFailure && error.kind === "auth";
    return [
      {
        name,
        level: "failed",
        detail: messageOf(error),
        advice: refused ? "Settings → Email accounts: the app password was refused: enter it again" : "Settings → Email accounts: check its servers and ports",
      },
    ];
  }
}

async function databaseCheck(
  name: string,
  keys: KeyRing,
  deps: SelfCheckConnections,
  row: Parameters<typeof open>[2] & { credentialId: string; name: string; allowedHosts: string[] },
  timeoutMs: number,
): Promise<SelfCheckResult[]> {
  const fix = `Credentials → ${row.name}: check its connection URL and its allowed hosts`;
  const secret = open(keys, row.credentialId, row);
  const host = databaseHost(secret);
  if (!host) return [{ name, level: "failed", detail: "It isn't a postgresql:// connection URL", advice: fix }];
  if (!hostMatches(host, row.allowedHosts)) return [{ name, level: "failed", detail: `Its host ${host} isn't one it allows`, advice: fix }];
  try {
    await (deps.pingDatabase ?? pingDatabase)(secret, timeoutMs);
  } catch (error) {
    return [{ name, level: "failed", detail: messageOf(error), advice: fix }];
  }
  return [{ name, level: "ok", detail: `It connects to ${host}, read-only` }];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
