import { accessTokens, Integrations, type AccessLogData, type AccessRefusalData } from "@realentity/storm-db";
import { ACCESS_TOKEN_PATTERN, sendTelegram } from "@realentity/storm-shared";
import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  UnauthorizedException,
} from "@nestjs/common";
import { type Response } from "express";
import { createHash } from "node:crypto";
import { PrismaService } from "../database/prisma.service";
import { AccessLimiter, type AccessLimits } from "./access-limiter";
import { type AuthenticatedAccess, type AuthenticatedRequest } from "./public.decorator";

export { type AccessLimits } from "./access-limiter";

export const ACCESS_LIMITS = Symbol("ACCESS_LIMITS");

export const DEFAULT_ACCESS_LIMITS: AccessLimits = {
  failuresPerAddress: 10,
  failureWindowMs: 10 * 60_000,
  blockMs: 15 * 60_000,
  callsPerTokenPerMinute: 120,
  logDays: 30,
};

/** `lastUsedAt` is written at most this often, so every call doesn't write. */
export const LAST_USED_RESOLUTION_MS = 60_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;
const SWEEP_EVERY_MS = 60_000;
const ROUTE_MAX = 200;

/** One answer for every token that doesn't let a call in: nothing says why. */
const refused = () => new UnauthorizedException();
/** RFC 6750: a 401 of a bearer-token route says the scheme it takes (and, when a token was sent, that it isn't one that works). */
const challenge = (sent: boolean) => `Bearer realm="Storm"${sent ? ', error="invalid_token"' : ""}`;
export const tooMany = () => new HttpException("Too many calls: wait a little", HttpStatus.TOO_MANY_REQUESTS);

/**
 * M81 (notes: public API, "The guard"): lets a call to a token route in, or refuses it. The token must be exactly
 * `Authorization: Bearer storm_…`; it is found by its SHA-256 (an index: nothing is compared in a way that leaks
 * time), and its expiry and revocation are checked on every call, with no cache. A call from a web page (an Origin) is
 * refused. Refused attempts with a token are counted per address, which is blocked for a while after too many (told on
 * Telegram, once an hour at most); calls are limited per token (AccessLimiter). Every call with a token Storm knows
 * goes into its access log, refused ones too; an attempt with a wrong token into the refusals (no user's). A call with
 * no token, an Origin's and a blocked address's write nothing: they can't fill the database. All by the route's
 * pattern, never a value; the token's value is never kept, logged or sent back.
 */
@Injectable()
export class TokenGate implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(TokenGate.name);
  private readonly limiter: AccessLimiter;
  private timers: NodeJS.Timeout[] = [];
  /** Replaceable in tests. */
  alert: (text: string) => Promise<void>;
  /** The time; replaceable in tests. */
  now: () => number = Date.now;

  constructor(
    private readonly prisma: PrismaService,
    integrations: Integrations,
    @Inject(ACCESS_LIMITS) private readonly limits: AccessLimits,
  ) {
    this.limiter = new AccessLimiter(limits);
    this.alert = (text) => sendTelegram(() => integrations.telegram(), text);
  }

  onApplicationBootstrap(): void {
    this.timers = [setInterval(() => void this.prune(), PRUNE_EVERY_MS), setInterval(() => this.limiter.sweep(this.now()), SWEEP_EVERY_MS)];
    for (const timer of this.timers) timer.unref();
    void this.prune();
  }

  onApplicationShutdown(): void {
    for (const timer of this.timers) clearInterval(timer);
  }

  /** Lets the call in (the token's owner and grants on the request), or throws 401, 403 or 429. */
  async admit(request: AuthenticatedRequest, response: Response): Promise<AuthenticatedAccess> {
    const now = this.now();
    const address = addressOf(request);
    const route = routeOf(request);

    if (this.limiter.blocked(address ?? "?", now)) throw tooMany();
    // For programs, not other sites' pages: a browser always says the page's origin, a program doesn't.
    if (request.headers.origin !== undefined) throw new ForbiddenException("The public API is for programs: a call from a web page (with an Origin) is refused");

    const sent = request.headers.authorization;
    const token = bearerOf(sent);
    const found = token ? await accessTokens.byHash(this.prisma.client, sha256(token)) : null;
    if (!found || !usable(found, now)) {
      // A token Storm knows (expired, revoked) goes into its own log; a wrong one into the refusals. None: nothing.
      if (found) this.write({ userId: found.userId, accessTokenId: found.accessTokenId, method: request.method, route, status: 401, address });
      else if (sent !== undefined) this.refusal({ method: request.method, route, status: 401, address });
      // Guessing a token means sending one: only a call with one counts towards blocking its address.
      if (sent !== undefined) this.failed(address, now);
      response.setHeader("WWW-Authenticate", challenge(sent !== undefined));
      throw refused();
    }

    if (!this.limiter.charge(found.accessTokenId, now)) {
      this.write({ userId: found.userId, accessTokenId: found.accessTokenId, method: request.method, route, status: 429, address });
      throw tooMany();
    }

    if (usedLongAgo(found.lastUsedAt, now)) {
      void accessTokens.markUsed(this.prisma.client, found.accessTokenId, new Date(now)).catch((error: Error) => this.logger.warn(error.message));
    }
    // What the call did, if its route said more than its pattern (an MCP call's tool and App), read once it is answered.
    response.on("finish", () =>
      this.write({
        userId: found.userId,
        accessTokenId: found.accessTokenId,
        method: request.method,
        route: request.accessCall ? `${route} ${request.accessCall}`.slice(0, ROUTE_MAX) : route,
        status: response.statusCode,
        address,
      }),
    );
    return {
      accessTokenId: found.accessTokenId,
      userId: found.userId,
      name: found.name,
      prefix: found.prefix,
      expiresAt: found.expiresAt,
      design: found.design,
      grants: found.grants,
    };
  }

  /** M81: `count` calls more for the token this minute (an MCP batch's other messages); false: over its limit. */
  charge(accessTokenId: string, count: number): boolean {
    return count <= 0 || this.limiter.charge(accessTokenId, this.now(), count);
  }

  private failed(address: string | null, now: number): void {
    const outcome = this.limiter.failed(address ?? "?", now);
    if (!outcome.tell) return;
    const minutes = Math.round(this.limits.failureWindowMs / 60_000);
    const blocked = Math.round(this.limits.blockMs / 60_000);
    const others = outcome.tell.addresses > 1 ? ` (${outcome.tell.addresses} addresses blocked since the last alert)` : "";
    void this.alert(
      `🔐 ${this.limits.failuresPerAddress} calls to Storm's API with a wrong, expired or revoked access token in ${minutes} minutes, from ${address ?? "an unknown address"}: it is blocked for ${blocked} minute${blocked === 1 ? "" : "s"}${others}. If that wasn't you, look at Settings → Access tokens.`,
    ).catch((error: Error) => this.logger.warn(error.message));
  }

  private write(entry: AccessLogData): void {
    void accessTokens.log.add(this.prisma.client, [entry]).catch((error: Error) => this.logger.warn(`access log: ${error.message}`));
  }

  private refusal(refusal: AccessRefusalData): void {
    void accessTokens.refusals.add(this.prisma.client, refusal).catch((error: Error) => this.logger.warn(`access refusals: ${error.message}`));
  }

  private async prune(): Promise<void> {
    try {
      const before = new Date(this.now() - this.limits.logDays * 24 * 60 * 60_000);
      await accessTokens.log.prune(this.prisma.client, before);
      await accessTokens.refusals.prune(this.prisma.client, before);
    } catch (error) {
      this.logger.warn(`access log: ${(error as Error).message}`);
    }
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A token found that still works: not revoked, not expired (an expiry is the first moment it doesn't). */
export function usable(token: { revokedAt: Date | null; expiresAt: Date | null }, now: number): boolean {
  return token.revokedAt === null && (token.expiresAt === null || token.expiresAt.getTime() > now);
}

/** Whether `lastUsedAt` is old enough to write again (never written: yes). */
export function usedLongAgo(lastUsedAt: Date | null, now: number): boolean {
  return lastUsedAt === null || now - lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS;
}

/** The token of `Authorization: Bearer storm_…`, exactly that; anything else, none. */
export function bearerOf(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer (\S+)$/.exec(header);
  const token = match?.[1];
  return token !== undefined && ACCESS_TOKEN_PATTERN.test(token) ? token : null;
}

/** Whether a request carries any bearer token (a session route refuses it). */
export function hasBearer(header: string | undefined): boolean {
  return typeof header === "string" && /^\s*bearer\b/i.test(header);
}

/** The caller's address as Express gives it (behind Storm's own proxy: the client's), at most 64 characters; none: null. */
export function addressOf(request: { ip?: string }): string | null {
  const ip = (request.ip ?? "").slice(0, 64);
  return ip === "" ? null : ip;
}

/** The route's pattern, as Express matched it (`/api/v1/token`): never the values in its path. */
function routeOf(request: AuthenticatedRequest): string {
  const pattern = (request.route as { path?: unknown } | undefined)?.path;
  return (typeof pattern === "string" ? `${request.baseUrl}${pattern}` : "(unmatched)").slice(0, ROUTE_MAX);
}
