import { type DataTypesView } from "@realentity/storm-shared";
import { Controller, Get } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { DataService } from "./data.service";

/** M68-T1: my data, across my Apps: the Data page's read. */
@Controller("data")
export class DataController {
  constructor(private readonly data: DataService) {}

  /** Every type of every App of mine, with its fields, counts, uses and pipelines. */
  @Get()
  types(@CurrentUser() user: AuthenticatedUser): Promise<DataTypesView> {
    return this.data.types(user.userId);
  }
}
