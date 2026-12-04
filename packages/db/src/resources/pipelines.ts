import { acronymFromTitle, freeAcronym, resolveIn, StormLookupError, type StormLookup, type StormScopes, type StormSignature } from "@realentity/storm-shared";
import { type Pipeline, type Prisma } from "../generated/prisma/client";
import { type Db, type Owner, type StormResolver } from "./resolver";

/** A pipeline row as a Storm resource: its id, acronym and title (its name). */
export type PipelineResource = Pipeline & { id: string; title: string };

function asResource(pipeline: Pipeline): PipelineResource {
  return { ...pipeline, id: pipeline.pipelineId, title: pipeline.name };
}

/** The user's pipelines in a scope: one App's, or those of no App. */
function inScope(owner: Owner, scope: StormScopes["pipeline"]): Prisma.PipelineWhereInput {
  return "userId" in scope ? { userId: owner.userId, appId: null } : { userId: owner.userId, appId: scope.appId };
}

/**
 * M74-T2a: the user's pipelines, by signature or lookup (resolver.ts). A pipeline's acronym is unique in its App, or
 * among the user's pipelines of no App; its title is its name; its App is the one its current version is in.
 */
export const pipelines: StormResolver<"pipeline", PipelineResource> & {
  freeAcronym(db: Db, owner: Owner, title: string): Promise<string>;
} = {
  kind: "pipeline",

  async get(db: Db, owner: Owner, signature: StormSignature<"pipeline">): Promise<PipelineResource> {
    const foreign = "scope" in signature && "userId" in signature.scope && signature.scope.userId !== owner.userId;
    const pipeline = foreign
      ? null
      : "id" in signature
        ? await db.pipeline.findFirst({ where: { pipelineId: signature.id, userId: owner.userId } })
        : await db.pipeline.findFirst({ where: { ...inScope(owner, signature.scope), acronym: signature.acronym } });
    if (!pipeline) throw new StormLookupError(signature, "none");
    return asResource(pipeline);
  },

  async find(db: Db, owner: Owner, lookup: StormLookup<"pipeline">): Promise<PipelineResource> {
    if (!("title" in lookup)) return this.get(db, owner, lookup);
    if ("userId" in lookup.scope && lookup.scope.userId !== owner.userId) throw new StormLookupError(lookup, "none");
    const all = await db.pipeline.findMany({ where: inScope(owner, lookup.scope) });
    return resolveIn(lookup, all.map(asResource));
  },

  /**
   * The acronym a new pipeline with this title gets: made from it, free among all the user's pipelines, so it stays
   * free in whichever App the pipeline goes to (T2c makes an App's pipelines' acronyms its file's keys).
   */
  async freeAcronym(db: Db, owner: Owner, title: string): Promise<string> {
    const taken = await db.pipeline.findMany({ where: { userId: owner.userId }, select: { acronym: true } });
    return freeAcronym(acronymFromTitle(title) ?? "pipeline", new Set(taken.map((p) => p.acronym)));
  },
};
