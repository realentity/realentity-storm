import { Module } from "@nestjs/common";
import { AppsModule } from "../apps/apps.module";
import { PipelinesModule } from "../pipelines/pipelines.module";
import { BundlesController } from "./bundles.controller";
import { BundlesService } from "./bundles.service";
import { EXAMPLE_FILES, shippedExamples } from "./example-files";
import { ExampleUpdatesController } from "./example-updates.controller";
import { ExampleUpdatesService } from "./example-updates.service";

/** M35-T5: import and export of Apps and pipelines as YAML; apart from both, as it saves both. */
@Module({
  imports: [AppsModule, PipelinesModule],
  controllers: [BundlesController, ExampleUpdatesController],
  providers: [BundlesService, ExampleUpdatesService, { provide: EXAMPLE_FILES, useValue: shippedExamples }],
  // M82-T3: the import check, for the Design right's check.
  exports: [BundlesService],
})
export class BundlesModule {}
