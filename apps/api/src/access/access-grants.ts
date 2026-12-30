import { grantAllows, grantsApp, grantsType, type AccessRight } from "@realentity/storm-shared";
import { Injectable, NotFoundException } from "@nestjs/common";
import { type AuthenticatedAccess } from "../auth/public.decorator";

/**
 * M81 (notes: public API, "The guard"): the one grant check of the public API, used by its routes before a service
 * runs and by the services again on what they actually read or write. What a token's grants don't name is a 404, the
 * same as what doesn't exist: nothing says what is there.
 */
@Injectable()
export class AccessGrants {
  /** The right on the App's type (or, for run, on the App), or 404. */
  assert(access: AuthenticatedAccess, appId: string, typeId: string | null, right: AccessRight): void {
    if (!grantAllows(access.grants, appId, typeId, right)) throw new NotFoundException();
  }

  /** The App is named by the grants (any right on it), or 404. */
  assertApp(access: AuthenticatedAccess, appId: string): void {
    if (!grantsApp(access.grants, appId)) throw new NotFoundException();
  }

  /** Whether the type is shown to the token (some right on it). */
  seesType(access: AuthenticatedAccess, appId: string, typeId: string): boolean {
    return grantsType(access.grants, appId, typeId);
  }

  /** The Apps the grants name, by id. */
  appIds(access: AuthenticatedAccess): string[] {
    return [...new Set(access.grants.filter((grant) => grantsApp([grant], grant.appId)).map((grant) => grant.appId))];
  }
}
