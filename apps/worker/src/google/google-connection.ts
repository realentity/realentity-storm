import { type KeyRing, open } from "@realentity/storm-crypto";
import { googleAccounts, type PrismaClient } from "@realentity/storm-db";
import {
  CALENDAR_SCOPE,
  DRIVE_SCOPE,
  GOOGLE_CALENDAR_API,
  GOOGLE_DRIVE_API,
  ReadFailure,
  refreshGoogleToken,
  statusKind,
  type ReadFailureCause,
} from "@realentity/storm-shared";
import { requestTo } from "../runner/outside-requests";
import { type StepContext } from "../runner/step-executor";

export interface GoogleOptions {
  /** Fixed (tests); else `client`. */
  clientId?: string;
  clientSecret?: string;
  /** M63: the OAuth client of Settings → Google, looked up when an access token is needed. */
  client?: () => Promise<{ clientId: string; clientSecret: string } | null>;
  /** Tests answer for Google (token endpoint, Calendar and Drive APIs). */
  fetch?: typeof fetch;
  /** The Calendar API's base address; tests point it at their server. */
  apiBase?: string;
  /** The Drive API's base address; tests point it at their server. */
  driveBase?: string;
}

/** What a call is for: each needs its own access, which the user may have left unticked at the sign-in. */
export type GoogleService = "calendar" | "drive";

const SERVICES: Record<GoogleService, { scope: string; name: string }> = {
  calendar: { scope: CALENDAR_SCOPE, name: "Google Calendar" },
  drive: { scope: DRIVE_SCOPE, name: "Google Drive" },
};

/**
 * M50-T8: whose Google: one of the user's Google accounts by id (a step's `account` slot, a Drive source's), else
 * their default one.
 */
export interface GoogleWho {
  userId: string;
  account?: string | null;
  /** M75-T4: the step's report of each outside request, for the log. */
  requested?: StepContext["requested"];
}

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whose Google a step uses: `account` is a google slot's name (filled on the pipeline or its App) or an account's id;
 * a slot not filled, or none given, is the default account.
 */
export function googleWho(
  context: { userId: string; googleAccounts?: Readonly<Record<string, string>>; requested?: StepContext["requested"] },
  account?: string | null,
): GoogleWho {
  const requested = context.requested ? { requested: context.requested } : {};
  if (!account) return { userId: context.userId, ...requested };
  if (ACCOUNT_ID.test(account)) return { userId: context.userId, account, ...requested };
  return { userId: context.userId, account: context.googleAccounts?.[account] ?? null, ...requested };
}

/** Google can't be used until the user signs in with Google again (or for the first time): the step waits for them. */
/** M75-T3: Storm's access to the account isn't taken (revoked, expired, a service not allowed): the credential's. */
export class GoogleNeedsMe extends ReadFailure {
  constructor(message: string) {
    super("auth", message);
    this.name = "GoogleNeedsMe";
  }
}

/** A minute less than Google says, so a token never expires mid-call. */
const EARLY_MS = 60_000;

/**
 * The user's Google accounts for the calendar steps (M14-T1) and topics' Drive folders (M43-T2), several since M50-T8:
 * the one asked for, else the default. A refresh token is opened only here, for a fresh access token (kept in memory until shortly before it expires). Google refusing it
 * (revoked, expired) marks the connection NEEDS_RECONNECT, and a call that works marks it CONNECTED again: Settings shows
 * the state as last seen; M79's self-check refreshes each account's token every 6 hours (`verify`). A service the user didn't allow (the calendar or Drive
 * unticked) needs them without breaking the connection for the other one.
 */
export class GoogleConnection {
  private readonly tokens = new Map<string, { token: string; scopes: string[]; expiresAt: number }>();
  private readonly send: typeof fetch;
  readonly apiBase: string;
  readonly driveBase: string;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly keys: KeyRing,
    private readonly options: GoogleOptions = {},
  ) {
    this.send = options.fetch ?? fetch;
    this.apiBase = options.apiBase ?? GOOGLE_CALENDAR_API;
    this.driveBase = options.driveBase ?? GOOGLE_DRIVE_API;
  }

  /** A Calendar API call as the user; JSON in and out. A 401 gets one fresh token, then needs the user. */
  async call<T>(
    who: GoogleWho,
    method: "GET" | "POST",
    path: string,
    query: Record<string, string> = {},
    body?: unknown,
  ): Promise<{ status: number; body: T }> {
    const url = `${this.apiBase}${path}${Object.keys(query).length ? `?${new URLSearchParams(query).toString()}` : ""}`;
    const response = await this.request(who, "calendar", url, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await response.json().catch(() => ({}))) as T & { error?: { message?: string } };
    if (response.status >= 400 && response.status !== 409) {
      throw new ReadFailure("answer", `Google Calendar answered ${response.status}${json.error?.message ? `: ${json.error.message}` : ""}`);
    }
    return { status: response.status, body: json };
  }

  /**
   * A request as the user to a Google API (`url`, absolute), its response as it came, errors other than access
   * included: the caller reads the body (JSON, or a file's bytes). A 401 gets one fresh token, then needs the user; a
   * 403 for a missing scope needs the user too.
   */
  async request(who: GoogleWho, service: GoogleService, url: string, init: RequestInit = {}): Promise<Response> {
    const { scope, name } = SERVICES[service];
    for (let attempt = 1; ; attempt++) {
      const { token, scopes, accountId, email } = await this.accessToken(who);
      // Connected before this service was asked for, or left unticked: only a reconnect adds it.
      if (!scopes.includes(scope))
        throw new GoogleNeedsMe(`Storm's access to ${email} doesn't include ${name}: reconnect it in Settings and allow it`);
      // M75-T4: each call one outside request in the log, its status as Google answered.
      const started = performance.now();
      const report = (status: number | null, failureKind: ReadFailureCause | null) =>
        who.requested?.({ ...requestTo(url), method: init.method ?? "GET", status, failureKind, durationMs: performance.now() - started, using: [`google:${accountId}`] });
      const response = await this.send(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(60_000),
      }).catch(async (error: unknown) => {
        await report(null, "connection");
        // M75-T3: no answer at all (DNS, refused, a timeout) is the connection's.
        throw new ReadFailure("connection", `Google could not be reached: ${error instanceof Error ? error.message : String(error)}`);
      });
      await report(response.status, response.status >= 400 ? statusKind(response.status) : null);
      if (response.status === 401) {
        this.tokens.delete(accountId);
        if (attempt === 1) continue;
        throw await this.broken(who, accountId, `Google no longer accepts Storm's access to ${email}`);
      }
      if (response.status === 403) {
        const text = await response.clone().text();
        if (/insufficient|ACCESS_TOKEN_SCOPE/i.test(text))
          throw new GoogleNeedsMe(`Storm's access to ${email} doesn't include ${name}: reconnect it in Settings and allow it`);
      }
      if (response.ok) await this.worked(who, accountId);
      return response;
    }
  }

  /**
   * M79-T2: the account's refresh token still gives an access token (a fresh one: a cached token isn't asked), with the
   * scopes it grants. Google refusing it marks the account NEEDS_RECONNECT, as a step's call does; one marked so already
   * is refused without asking Google (only reconnecting it in Settings clears that).
   */
  async verify(who: GoogleWho & { account: string }): Promise<{ email: string; scopes: string[] }> {
    this.tokens.delete(who.account);
    const { email, scopes, accountId } = await this.accessToken(who);
    await this.worked(who, accountId);
    return { email, scopes };
  }

  /** The account asked for (the user's), else the default; a fresh access token for it, cached until shortly before it expires. */
  private async accessToken(who: GoogleWho): Promise<{ token: string; scopes: string[]; accountId: string; email: string }> {
    const { clientId, clientSecret } = (await this.options.client?.()) ?? this.options;
    if (!clientId || !clientSecret) throw new Error("Google isn't set up: add its OAuth client in Settings → Google");
    const row = who.account
      ? await googleAccounts.tryGet(this.prisma, { userId: who.userId }, who.account)
      : await googleAccounts.tryDefault(this.prisma, { userId: who.userId });
    if (!row)
      throw new GoogleNeedsMe(
        who.account ? "That Google account is no longer connected: choose another" : "Google isn't connected: connect it in Settings",
      );
    const cached = this.tokens.get(row.googleAccountId);
    if (cached && cached.expiresAt > Date.now()) return { ...cached, accountId: row.googleAccountId, email: row.email };
    if (row.status === "NEEDS_RECONNECT") throw new GoogleNeedsMe(row.brokenReason ?? `${row.email} needs reconnecting`);
    const result = await refreshGoogleToken(this.send, { clientId, clientSecret }, open(this.keys, row.googleAccountId, row));
    if (!result.ok) {
      if (result.reconnect)
        throw await this.broken(who, row.googleAccountId, `${row.email}: ${result.error}: it was revoked or has expired`);
      // M75-T3: Google not reached is the connection's; a token it refuses otherwise (the OAuth client's) the credential's.
      throw new ReadFailure(result.unreachable ? "connection" : "auth", result.error);
    }
    // What the refresh grants (Google says it); the sign-in's scopes when it doesn't.
    const fresh = {
      token: result.accessToken,
      scopes: result.scopes.length ? result.scopes : row.scopes,
      expiresAt: Date.now() + result.expiresIn * 1000 - EARLY_MS,
    };
    this.tokens.set(row.googleAccountId, fresh);
    return { ...fresh, accountId: row.googleAccountId, email: row.email };
  }

  /** M74-T9c: the user's account (whose it is was checked when it was read), by its id. */
  private async broken(who: GoogleWho, googleAccountId: string, reason: string): Promise<GoogleNeedsMe> {
    this.tokens.delete(googleAccountId);
    await googleAccounts.markBroken(this.prisma, { userId: who.userId }, googleAccountId, reason);
    return new GoogleNeedsMe(reason);
  }

  private async worked(who: GoogleWho, googleAccountId: string): Promise<void> {
    await googleAccounts.markWorked(this.prisma, { userId: who.userId }, googleAccountId);
  }
}
