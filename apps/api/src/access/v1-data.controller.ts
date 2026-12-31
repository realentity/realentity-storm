import {
  PublicItemsQuerySchema,
  PublicItemValuesSchema,
  type PublicAppView,
  type PublicItemsQuery,
  type PublicItemsView,
  type PublicItemValues,
  type PublicItemView,
  type PublicTypeView,
} from "@realentity/storm-shared";
import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, type PipeTransform, Patch, Post, Query } from "@nestjs/common";
import { CurrentAccess, TokenRoute, type AuthenticatedAccess } from "../auth/public.decorator";
import { ZodBodyPipe } from "../common/zod-body.pipe";
import { PublicDataService } from "./public-data.service";

/** A path's App, type or key, within bounds; anything else is a 404, as something that isn't there. */
class BoundedPipe implements PipeTransform<unknown, string> {
  constructor(private readonly max: number) {}

  transform(value: unknown): string {
    if (typeof value !== "string" || value.length === 0 || value.length > this.max) throw new NotFoundException();
    return value;
  }
}
const Ref = new BoundedPipe(64);
const Key = new BoundedPipe(500);

/**
 * M81-T2: `/api/v1/apps`: the Apps the token's grants name, their types, and their data items: read, added, changed
 * and deleted as the grants allow (notes: public API). An App or a type by its id or its acronym.
 */
@TokenRoute()
@Controller("v1/apps")
export class V1DataController {
  constructor(private readonly data: PublicDataService) {}

  @Get()
  apps(@CurrentAccess() access: AuthenticatedAccess): Promise<PublicAppView[]> {
    return this.data.apps(access);
  }

  @Get(":app/types")
  types(@CurrentAccess() access: AuthenticatedAccess, @Param("app", Ref) app: string): Promise<PublicTypeView[]> {
    return this.data.types(access, app);
  }

  @Get(":app/types/:type/items")
  list(
    @CurrentAccess() access: AuthenticatedAccess,
    @Param("app", Ref) app: string,
    @Param("type", Ref) type: string,
    @Query(new ZodBodyPipe(PublicItemsQuerySchema)) query: PublicItemsQuery,
  ): Promise<PublicItemsView> {
    return this.data.list(access, app, type, query);
  }

  @Get(":app/types/:type/items/:key")
  get(
    @CurrentAccess() access: AuthenticatedAccess,
    @Param("app", Ref) app: string,
    @Param("type", Ref) type: string,
    @Param("key", Key) key: string,
  ): Promise<PublicItemView> {
    return this.data.get(access, app, type, key);
  }

  /** An item added (a type added by hand: of mine, or a list with `add`). The item back if the token reads it, else its key. */
  @Post(":app/types/:type/items")
  add(
    @CurrentAccess() access: AuthenticatedAccess,
    @Param("app", Ref) app: string,
    @Param("type", Ref) type: string,
    @Body(new ZodBodyPipe(PublicItemValuesSchema)) body: PublicItemValues,
  ): Promise<PublicItemView | { key: string }> {
    return this.data.add(access, app, type, body.values);
  }

  /** Its fields changed: a missing one stays, null clears it. */
  @Patch(":app/types/:type/items/:key")
  change(
    @CurrentAccess() access: AuthenticatedAccess,
    @Param("app", Ref) app: string,
    @Param("type", Ref) type: string,
    @Param("key", Key) key: string,
    @Body(new ZodBodyPipe(PublicItemValuesSchema)) body: PublicItemValues,
  ): Promise<PublicItemView | { key: string }> {
    return this.data.change(access, app, type, key, body.values);
  }

  /** Deleted, as on its page: 409 with what points at it, unless `force=true`. */
  @Delete(":app/types/:type/items/:key")
  @HttpCode(204)
  remove(
    @CurrentAccess() access: AuthenticatedAccess,
    @Param("app", Ref) app: string,
    @Param("type", Ref) type: string,
    @Param("key", Key) key: string,
    @Query("force") force?: string,
  ): Promise<void> {
    return this.data.remove(access, app, type, key, force === "true");
  }
}
