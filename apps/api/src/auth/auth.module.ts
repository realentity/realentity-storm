import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AccessGuard } from "./access.guard";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { SessionService } from "./session.service";
import { ACCESS_LIMITS, DEFAULT_ACCESS_LIMITS, TokenGate } from "./token-gate.service";

@Module({
  controllers: [AuthController],
  // M81: one guard for every route, by its kind: the session, an access token (TokenGate), or public.
  providers: [
    AuthService,
    SessionService,
    { provide: ACCESS_LIMITS, useValue: DEFAULT_ACCESS_LIMITS },
    TokenGate,
    { provide: APP_GUARD, useClass: AccessGuard },
  ],
  exports: [SessionService, AuthService, TokenGate],
})
export class AuthModule {}
