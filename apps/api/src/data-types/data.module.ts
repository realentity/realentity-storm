import { Module } from "@nestjs/common";
import { DataController } from "./data.controller";
import { DataService } from "./data.service";

/** M68: the Data page: my data across my Apps. */
@Module({
  controllers: [DataController],
  providers: [DataService],
})
export class DataModule {}
