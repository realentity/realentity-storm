import { SESSION_COOKIE } from "@realentity/storm-shared";
import { type CanActivate, type ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { type Response } from "express";
import { IS_PUBLIC, IS_TOKEN_ROUTE, type AuthenticatedRequest } from "./public.decorator";
import { SessionService } from "./session.service";
import { hasBearer, TokenGate } from "./token-gate.service";

/**
 * The one global guard (M81, notes: public API, "The guard"): it decides by the route's kind, and the two kinds never
 * mix.
 * - A token route (`@TokenRoute()`, the public API): an access token only (TokenGate); the session cookie is not looked
 *   at, so a browser's session never reaches it.
 * - Every other route: a valid session cookie, and no bearer token at all: a token sent there is a 401, whatever the
 *   cookie. So a new route is closed to tokens until it is marked as theirs.
 * - `@Public()` routes (login, health, the hooks with their own signatures) check what they take themselves.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    private readonly gate: TokenGate,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const tokenRoute = this.reflector.getAllAndOverride<boolean>(IS_TOKEN_ROUTE, targets) === true;
    const publicRoute = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets) === true;
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();

    if (tokenRoute) {
      // A route marked both ways is a mistake: refused rather than left open.
      if (publicRoute) throw new UnauthorizedException();
      request.access = await this.gate.admit(request, context.switchToHttp().getResponse<Response>());
      return true;
    }
    if (publicRoute) return true;

    if (hasBearer(request.headers.authorization)) throw new UnauthorizedException();
    const cookies = request.cookies as Record<string, string | undefined> | undefined;
    const token = cookies?.[SESSION_COOKIE];
    const user = token ? await this.sessions.resolve(token) : null;
    if (!user) {
      throw new UnauthorizedException();
    }
    request.user = user;
    return true;
  }
}
