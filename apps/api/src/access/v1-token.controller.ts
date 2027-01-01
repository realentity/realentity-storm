import { accessTokens } from "@realentity/storm-db";
import { type AccessTokenSelfView } from "@realentity/storm-shared";
import { Controller, Get, UnauthorizedException } from "@nestjs/common";
import { CurrentAccess, TokenRoute, type AuthenticatedAccess } from "../auth/public.decorator";
import { PrismaService } from "../database/prisma.service";
import { grantViews } from "./access-tokens.service";

/** M81: `GET /api/v1/token`: what the token a call comes with may do (a client checks its token with it). */
@TokenRoute()
@Controller("v1/token")
export class V1TokenController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async self(@CurrentAccess() access: AuthenticatedAccess): Promise<AccessTokenSelfView> {
    const row = await accessTokens.tryGet(this.prisma.client, { userId: access.userId }, access.accessTokenId);
    if (!row) throw new UnauthorizedException();
    return { name: row.name, prefix: row.prefix, expiresAt: row.expiresAt?.toISOString() ?? null, design: row.design, grants: grantViews(row) };
  }
}
