import { Module } from "@nestjs/common";
import { AppsModule } from "../apps/apps.module";
import { AuthModule } from "../auth/auth.module";
import { BundlesModule } from "../bundles/bundles.module";
import { RunsModule } from "../runs/runs.module";
import { AccessGrants } from "./access-grants";
import { AccessTokensController } from "./access-tokens.controller";
import { AccessTokensService } from "./access-tokens.service";
import { DesignService } from "./design.service";
import { McpController } from "./mcp.controller";
import { McpService } from "./mcp.service";
import { PublicDataService } from "./public-data.service";
import { PublicRunsService } from "./public-runs.service";
import { V1DataController } from "./v1-data.controller";
import { V1DesignController } from "./v1-design.controller";
import { V1OpenApiController } from "./v1-openapi.controller";
import { V1RunsController } from "./v1-runs.controller";
import { V1TokenController } from "./v1-token.controller";

/** M81 (notes: public API): access tokens, their grants, and the public API's own routes; M82: the design routes. */
@Module({
  imports: [AuthModule, AppsModule, RunsModule, BundlesModule],
  controllers: [AccessTokensController, V1TokenController, V1DataController, V1RunsController, V1DesignController, V1OpenApiController, McpController],
  providers: [AccessTokensService, AccessGrants, PublicDataService, PublicRunsService, DesignService, McpService],
  exports: [AccessGrants],
})
export class AccessModule {}
