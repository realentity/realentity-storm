import { Module } from "@nestjs/common";
import { BindingsModule } from "../bindings/bindings.module";
import { sealKeysProvider } from "../config/server-env";
import { RunsModule } from "../runs/runs.module";
import { AppFilesController } from "./app-files.controller";
import { AppFilesService } from "./app-files.service";
import { AppDataActionsService } from "./app-data-actions.service";
import { AppPagesController } from "./app-pages.controller";
import { AppPagesService } from "./app-pages.service";
import { TypeItemsService } from "./type-items.service";
import { AppUsesController } from "./app-uses.controller";
import { AppUsesService } from "./app-uses.service";
import { ApprovedTargetsController } from "./approved-targets.controller";
import { ApprovedTargetsService } from "./approved-targets.service";
import { AppsController } from "./apps.controller";
import { AppsService } from "./apps.service";
import { EntityActionsService } from "./entity-actions.service";

@Module({
  imports: [RunsModule, BindingsModule],
  // AppPagesController first: its /apps/menu before AppsController's /apps/:appId.
  controllers: [AppPagesController, AppsController, AppFilesController, AppUsesController, ApprovedTargetsController],
  providers: [AppsService, AppPagesService, TypeItemsService, EntityActionsService, AppFilesService, AppUsesService, AppDataActionsService, ApprovedTargetsService, sealKeysProvider],
  exports: [AppsService, AppUsesService, EntityActionsService],
})
export class AppsModule {}
