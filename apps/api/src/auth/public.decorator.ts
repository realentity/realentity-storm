import { type AccessGrantRow } from "@realentity/storm-shared";
import { createParamDecorator, type ExecutionContext, SetMetadata } from "@nestjs/common";
import { type Request } from "express";

export const IS_PUBLIC = "isPublic";
export const IS_TOKEN_ROUTE = "isTokenRoute";

/** Marks a route as reachable without a session (health, login). Everything else requires one. */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);

/**
 * M81: a route of the public API (`/api/v1`, `/api/mcp`): reached with an access token only, never the session
 * cookie. Every route without it takes the session only, and refuses a token.
 */
export const TokenRoute = (): MethodDecorator & ClassDecorator => SetMetadata(IS_TOKEN_ROUTE, true);

/** M81: the access token a call came with, as the guard let it in: whose it is, and its grants. */
export interface AuthenticatedAccess {
  accessTokenId: string;
  userId: string;
  name: string;
  prefix: string;
  expiresAt: Date | null;
  /** M82: Storm's steps, formats and the App file check (the Design right). */
  design: boolean;
  grants: AccessGrantRow[];
}

export interface AuthenticatedUser {
  userId: string;
  email: string;
  userSessionId: string;
  expiresAt: Date;
}

export type AuthenticatedRequest = Request & {
  user?: AuthenticatedUser;
  access?: AuthenticatedAccess;
  /** M81: what a call to a token route did beyond its route's pattern (an MCP call's tool and App), for its access log; never a value. */
  accessCall?: string;
};

/** M81: the access token of a token route, set by the guard. */
export const CurrentAccess = createParamDecorator((_data: unknown, context: ExecutionContext): AuthenticatedAccess => {
  const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
  if (!request.access) {
    throw new Error("CurrentAccess used on a route that isn't a token route");
  }
  return request.access;
});

/** The signed-in user, set by the guard (AccessGuard). */
export const CurrentUser = createParamDecorator((_data: unknown, context: ExecutionContext): AuthenticatedUser => {
  const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
  if (!request.user) {
    throw new Error("CurrentUser used on a public route");
  }
  return request.user;
});
