import { Module } from "@nestjs/common";
import { OutsideSystemsController } from "./outside-systems.controller";
import { OutsideSystemsService } from "./outside-systems.service";

/** M75-T4: Settings → Outside systems. */
@Module({
  controllers: [OutsideSystemsController],
  providers: [OutsideSystemsService],
})
export class OutsideSystemsModule {}
