import { Module } from "@nestjs/common";
import { AppsModule } from "../apps/apps.module";
import { AuthModule } from "../auth/auth.module";
import { AccessGrants } from "./access-grants";
import { AccessTokensController } from "./access-tokens.controller";
import { AccessTokensService } from "./access-tokens.service";
import { PublicDataService } from "./public-data.service";
import { V1DataController } from "./v1-data.controller";
import { V1OpenApiController } from "./v1-openapi.controller";
import { V1TokenController } from "./v1-token.controller";

/** M81 (notes: public API): access tokens, their grants, and the public API's own routes. */
@Module({
  imports: [AuthModule, AppsModule],
  controllers: [AccessTokensController, V1TokenController, V1DataController, V1OpenApiController],
  providers: [AccessTokensService, AccessGrants, PublicDataService],
  exports: [AccessGrants],
})
export class AccessModule {}
