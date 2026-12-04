import { acronymFromTitle, freeAcronym, resolveIn, StormLookupError, type StormLookup, type StormSignature } from "@realentity/storm-shared";
import { type App } from "../generated/prisma/client";
import { type Db, type Owner, type StormResolver } from "./resolver";

/** An App row as a Storm resource: its id, acronym and title (its name). */
export type AppResource = App & { id: string; title: string };

function asResource(app: App): AppResource {
  return { ...app, id: app.appId, title: app.name };
}

/**
 * M74-T2a: the user's Apps, by signature or lookup (resolver.ts). An App's acronym is unique among the user's Apps;
 * its title is its name.
 */
export const apps: StormResolver<"app", AppResource> & {
  freeAcronym(db: Db, owner: Owner, title: string): Promise<string>;
} = {
  kind: "app",

  async get(db: Db, owner: Owner, signature: StormSignature<"app">): Promise<AppResource> {
    const app =
      "id" in signature
        ? await db.app.findFirst({ where: { appId: signature.id, userId: owner.userId } })
        : signature.scope.userId === owner.userId
          ? await db.app.findFirst({ where: { userId: owner.userId, acronym: signature.acronym } })
          : null;
    if (!app) throw new StormLookupError(signature, "none");
    return asResource(app);
  },

  async find(db: Db, owner: Owner, lookup: StormLookup<"app">): Promise<AppResource> {
    if (!("title" in lookup)) return this.get(db, owner, lookup);
    if (lookup.scope.userId !== owner.userId) throw new StormLookupError(lookup, "none");
    const all = await db.app.findMany({ where: { userId: owner.userId } });
    return resolveIn(lookup, all.map(asResource));
  },

  /** The acronym a new App with this title gets: made from it, free among the user's Apps. */
  async freeAcronym(db: Db, owner: Owner, title: string): Promise<string> {
    const taken = await db.app.findMany({ where: { userId: owner.userId }, select: { acronym: true } });
    return freeAcronym(acronymFromTitle(title) ?? "app", new Set(taken.map((a) => a.acronym)));
  },
};
