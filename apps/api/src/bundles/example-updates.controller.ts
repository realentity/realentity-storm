import { type AppExampleView, type ExampleUpdateCheckView } from "@realentity/storm-shared";
import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from "@nestjs/common";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { ExampleUpdatesService } from "./example-updates.service";

/** Row 50: an App installed from one of Storm's examples, updated from it. */
@Controller("apps/:appId/example")
export class ExampleUpdatesController {
  constructor(private readonly updates: ExampleUpdatesService) {}

  /** The example it was installed from, and whether Storm's is newer; `example: null` when none of Storm's. */
  @Get()
  async of(@CurrentUser() user: AuthenticatedUser, @Param("appId", ParseUUIDPipe) appId: string): Promise<{ example: AppExampleView | null }> {
    return { example: await this.updates.of(user.userId, appId) };
  }

  /** What updating it from the example would do, nothing saved. */
  @Post("check")
  @HttpCode(200)
  check(@CurrentUser() user: AuthenticatedUser, @Param("appId", ParseUUIDPipe) appId: string): Promise<ExampleUpdateCheckView> {
    return this.updates.check(user.userId, appId);
  }

  /** Updated from the example: all of it, or nothing. */
  @Post("update")
  @HttpCode(200)
  update(@CurrentUser() user: AuthenticatedUser, @Param("appId", ParseUUIDPipe) appId: string): Promise<ExampleUpdateCheckView> {
    return this.updates.update(user.userId, appId);
  }
}
