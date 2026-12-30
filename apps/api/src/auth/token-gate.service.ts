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
import { type AuthenticatedAccess, type AuthenticatedRequest } from "./public.decorator";

/** M81: the gate's limits; the tests give their own. */
export interface AccessLimits {
  /** Refused attempts from one address within `failureWindowMs` before it is blocked… */
  failuresPerAddress: number;
  failureWindowMs: number;
  /** …for this long (every call from it refused, with a good token too). */
  blockMs: number;
  /** Calls one token makes in a minute before it waits. */
  callsPerTokenPerMinute: number;
  /** How long the access log is kept. */
  logDays: number;
}

export const ACCESS_LIMITS = Symbol("ACCESS_LIMITS");

export const DEFAULT_ACCESS_LIMITS: AccessLimits = {
  failuresPerAddress: 10,
  failureWindowMs: 10 * 60_000,
  blockMs: 15 * 60_000,
  callsPerTokenPerMinute: 120,
  logDays: 30,
};

/** `lastUsedAt` is written at most this often, so every call doesn't write. */
const LAST_USED_RESOLUTION_MS = 60_000;
/** An address's block is told on Telegram at most once in this time. */
const ALERT_EVERY_MS = 60 * 60_000;
const PRUNE_EVERY_MS = 6 * 60 * 60_000;
const ROUTE_MAX = 200;

/** One answer for every token that doesn't let a call in: nothing says why. */
const refused = () => new UnauthorizedException();
const tooMany = () => new HttpException("Too many calls: wait a little", HttpStatus.TOO_MANY_REQUESTS);

/**
 * M81 (notes: public API, "The guard"): lets a call to a token route in, or refuses it. The token must be exactly
 * `Authorization: Bearer storm_…`; it is found by its SHA-256 (an index: nothing is compared in a way that leaks
 * time), and its expiry and revocation are checked on every call, with no cache. Refused attempts are counted per
 * address, which is blocked for a while after too many (and that is told on Telegram); calls are limited per token.
 * Every call with a token Storm knows goes into its access log, refused ones too; an attempt with no token it knows,
 * into the refusals (no user's). Both by the route's pattern, never a value. The token's
 * value is never kept, logged or sent back.
 */
@Injectable()
export class TokenGate implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(TokenGate.name);
  private readonly limits: AccessLimits;
  private readonly failures = new Map<string, number[]>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly toldAt = new Map<string, number>();
  private readonly calls = new Map<string, number[]>();
  private timer: NodeJS.Timeout | null = null;
  /** Replaceable in tests. */
  alert: (text: string) => Promise<void>;

  constructor(
    private readonly prisma: PrismaService,
    integrations: Integrations,
    @Inject(ACCESS_LIMITS) limits: AccessLimits,
  ) {
    this.limits = limits;
    this.alert = (text) => sendTelegram(() => integrations.telegram(), text);
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => void this.prune(), PRUNE_EVERY_MS);
    this.timer.unref();
    void this.prune();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Lets the call in (the token's owner and grants on the request), or throws 401 or 429. */
  async admit(request: AuthenticatedRequest, response: Response): Promise<AuthenticatedAccess> {
    const now = Date.now();
    const address = (request.ip ?? "").slice(0, 64) || null;
    const route = routeOf(request);
    const key = address ?? "?";

    if ((this.blockedUntil.get(key) ?? 0) > now) {
      this.refusal({ method: request.method, route, status: 429, address });
      throw tooMany();
    }

    // For programs, not other sites' pages: a browser always says the page's origin, a program doesn't.
    if (request.headers.origin !== undefined) {
      this.refusal({ method: request.method, route, status: 403, address });
      throw new ForbiddenException("The public API is for programs: a call from a web page (with an Origin) is refused");
    }

    const token = bearerOf(request.headers.authorization);
    const found = token ? await accessTokens.byHash(this.prisma.client, sha256(token)) : null;
    if (!found || found.revokedAt || (found.expiresAt && found.expiresAt.getTime() <= now)) {
      // A token Storm knows (expired, revoked) goes into its own log; any other attempt is no user's.
      if (found) this.write({ userId: found.userId, accessTokenId: found.accessTokenId, method: request.method, route, status: 401, address });
      else this.refusal({ method: request.method, route, status: 401, address });
      // Guessing a token means sending one: only a call with one counts towards blocking its address.
      if (request.headers.authorization !== undefined) this.failed(key, address, now);
      throw refused();
    }

    if (!this.withinCalls(found.accessTokenId, now)) {
      this.write({ userId: found.userId, accessTokenId: found.accessTokenId, method: request.method, route, status: 429, address });
      throw tooMany();
    }

    if (!found.lastUsedAt || now - found.lastUsedAt.getTime() > LAST_USED_RESOLUTION_MS) {
      void accessTokens.markUsed(this.prisma.client, found.accessTokenId, new Date(now)).catch((error: Error) => this.logger.warn(error.message));
    }
    response.on("finish", () =>
      this.write({ userId: found.userId, accessTokenId: found.accessTokenId, method: request.method, route, status: response.statusCode, address }),
    );
    return {
      accessTokenId: found.accessTokenId,
      userId: found.userId,
      name: found.name,
      prefix: found.prefix,
      expiresAt: found.expiresAt,
      grants: found.grants,
    };
  }

  /** A refused attempt from the address: blocked after too many in the window, and told once in a while. */
  private failed(key: string, address: string | null, now: number): void {
    const recent = (this.failures.get(key) ?? []).filter((at) => now - at < this.limits.failureWindowMs);
    recent.push(now);
    this.failures.set(key, recent);
    if (recent.length < this.limits.failuresPerAddress) return;
    this.failures.delete(key);
    this.blockedUntil.set(key, now + this.limits.blockMs);
    if (now - (this.toldAt.get(key) ?? 0) < ALERT_EVERY_MS) return;
    this.toldAt.set(key, now);
    const minutes = Math.round(this.limits.failureWindowMs / 60_000);
    const blocked = Math.round(this.limits.blockMs / 60_000);
    void this.alert(
      `🔐 ${recent.length} calls to Storm's API with a wrong, expired or revoked access token in ${minutes} minutes, from ${address ?? "an unknown address"}: it is blocked for ${blocked} minute${blocked === 1 ? "" : "s"}. If that wasn't you, look at Settings → Access tokens.`,
    ).catch((error: Error) => this.logger.warn(error.message));
  }

  /** Whether the token is within its calls per minute (and counts this one). */
  private withinCalls(accessTokenId: string, now: number): boolean {
    const recent = (this.calls.get(accessTokenId) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= this.limits.callsPerTokenPerMinute) {
      this.calls.set(accessTokenId, recent);
      return false;
    }
    recent.push(now);
    this.calls.set(accessTokenId, recent);
    return true;
  }

  private write(entry: AccessLogData): void {
    void accessTokens.log.add(this.prisma.client, [entry]).catch((error: Error) => this.logger.warn(`access log: ${error.message}`));
  }

  private refusal(refusal: AccessRefusalData): void {
    void accessTokens.refusals.add(this.prisma.client, refusal).catch((error: Error) => this.logger.warn(`access refusals: ${error.message}`));
  }

  private async prune(): Promise<void> {
    try {
      const before = new Date(Date.now() - this.limits.logDays * 24 * 60 * 60_000);
      await accessTokens.log.prune(this.prisma.client, before);
      await accessTokens.refusals.prune(this.prisma.client, before);
    } catch (error) {
      this.logger.warn(`access log: ${(error as Error).message}`);
    }
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The token of `Authorization: Bearer storm_…`, exactly that; anything else, none. */
export function bearerOf(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer (\S+)$/.exec(header);
  const token = match?.[1];
  return token && ACCESS_TOKEN_PATTERN.test(token) ? token : null;
}

/** Whether a request carries any bearer token (a session route refuses it). */
export function hasBearer(header: string | undefined): boolean {
  return typeof header === "string" && /^\s*bearer\b/i.test(header);
}

/** The route's pattern, as Express matched it (`/api/v1/token`): never the values in its path. */
function routeOf(request: AuthenticatedRequest): string {
  const pattern = (request.route as { path?: unknown } | undefined)?.path;
  return (typeof pattern === "string" ? `${request.baseUrl}${pattern}` : "(unmatched)").slice(0, ROUTE_MAX);
}
