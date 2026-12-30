import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { AccessGrants } from "./access-grants";
import { AccessTokensController } from "./access-tokens.controller";
import { AccessTokensService } from "./access-tokens.service";
import { V1TokenController } from "./v1-token.controller";

/** M81 (notes: public API): access tokens, their grants, and the public API's own routes. */
@Module({
  imports: [AuthModule],
  controllers: [AccessTokensController, V1TokenController],
  providers: [AccessTokensService, AccessGrants],
  exports: [AccessGrants],
})
export class AccessModule {}
