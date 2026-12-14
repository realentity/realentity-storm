import { OutsideRequestsQuerySchema, type OutsideRequestsQuery, type OutsideRequestView, type OutsideSystemView } from "@realentity/storm-shared";
import { Controller, Get, Query } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { OutsideSystemsService } from "./outside-systems.service";

/** M75-T4: Settings → Outside systems, read only. */
@Controller("outside-systems")
export class OutsideSystemsController {
  constructor(private readonly systems: OutsideSystemsService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<OutsideSystemView[]> {
    return this.systems.list(user.userId);
  }

  /** One system's latest requests, by its connection. */
  @Get("requests")
  requests(@CurrentUser() user: AuthenticatedUser, @Query(new ZodBodyPipe(OutsideRequestsQuerySchema)) query: OutsideRequestsQuery): Promise<OutsideRequestView[]> {
    return this.systems.requests(user.userId, query.connection);
  }
}
