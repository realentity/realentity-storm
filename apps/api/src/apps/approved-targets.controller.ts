import { type ApprovedTargetView } from "@realentity/storm-shared";
import { Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ApprovedTargetsService } from "./approved-targets.service";

/** M59-T5: the addresses and hosts from an App's data that its gates know, approved once in Storm. */
@Controller("apps/:appId/approved-targets")
export class ApprovedTargetsController {
  constructor(private readonly targets: ApprovedTargetsService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser, @Param("appId", ParseUUIDPipe) appId: string): Promise<ApprovedTargetView[]> {
    return this.targets.list(user.userId, appId);
  }

  /** Forgotten: new again at the next gate. */
  @Delete(":approvedTargetId")
  @HttpCode(204)
  forget(
    @CurrentUser() user: AuthenticatedUser,
    @Param("appId", ParseUUIDPipe) appId: string,
    @Param("approvedTargetId", ParseUUIDPipe) approvedTargetId: string,
  ): Promise<void> {
    return this.targets.forget(user.userId, appId, approvedTargetId);
  }
}
