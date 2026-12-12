import { collections as collectionResources, dataItems, StormRemadeError, type Collection, type PrismaClient } from "@realentity/storm-db";
import { canonicalJson, matchesAll, valueAt, type Condition } from "@realentity/storm-shared";
import { type StepContext, type StepExecutor } from "../runner/step-executor";
import { type CredentialVault } from "../secrets/credential-vault";
import { appType, saveEntities } from "./entity-steps";

export { valueAt };

type Item = Record<string, unknown>;

/** Who runs a step, and the collections its version holds by id (M74-T6d2). */
export type CollectionsNamed = Pick<StepContext, "userId" | "collectionIds">;

/**
 * M74-T6d2: the collection data.history names by acronym: the one its version holds by id (one removed and made again since:
 * StormRemadeError; one removed with none in its place: an error); else, a version from before or one saved before the
 * collection was made, the user's of that acronym. Null: the user has none yet (a reader sees nothing; the first write
 * makes it, `collectionToWrite`).
 */
export async function namedCollection(prisma: PrismaClient, context: CollectionsNamed, acronym: string): Promise<Collection | null> {
  const owner = { userId: context.userId };
  const held = context.collectionIds ?? {};
  if (Object.hasOwn(held, acronym)) {
    const collection = await collectionResources.tryGet(prisma, owner, held[acronym]);
    if (collection) return collection;
    if (await collectionResources.byAcronym(prisma, owner, acronym)) throw new StormRemadeError(`The collection "${acronym}"`);
    throw new Error(`There is no collection "${acronym}" any more: save the pipeline again`);
  }
  return collectionResources.byAcronym(prisma, owner, acronym);
}

/** M74-T6d2: the collection data.history writes into: the one it names, made now (by its first write) if there is none. */
export async function collectionToWrite(prisma: PrismaClient, context: CollectionsNamed, acronym: string, named: Collection | null): Promise<Collection> {
  return named ?? (await collectionResources.make(prisma, { userId: context.userId }, acronym));
}

/**
 * data.dedupe: the first item per `key` value wins. Items without the key are all kept. With `againstType`, items whose
 * key is already an entity of that type of the pipeline's App go too: each comes through once (M77-T4: against a
 * collection is retired with data.save's).
 */
export class DedupeStep implements StepExecutor {
  readonly type = "data.dedupe";

  constructor(private readonly prisma?: PrismaClient) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { from, key, againstType } = input as { from: Item[]; key: string; againstType?: string };
    const seen = new Set<string>();
    let items = from.filter((item) => {
      const value = valueAt(item, key);
      if (value === undefined || value === null) return true;
      const id = canonicalJson(value);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (againstType) {
      // M33: the items whose key is already an entity of the type (removed ones too: seen before is seen).
      if (!this.prisma) throw new Error("data.dedupe against a type needs the database");
      const { typeId } = await appType(this.prisma, context, againstType);
      const keys = items.map((item) => valueAt(item, key)).filter((value): value is string => typeof value === "string");
      const saved = new Set(await dataItems.keys(this.prisma, { userId: context.userId }, { typeId }, { keys }));
      items = items.filter((item) => !saved.has(valueAt(item, key) as string));
    }
    return { items, duplicates: from.length - items.length };
  }
}

interface SaveInput {
  items: Item[];
  fields?: string[];
  complete: boolean;
  type: string;
  stage?: string;
}

/**
 * data.save into a type of the pipeline's App (M30), saying what was added, what changed and, for a complete list, what
 * was removed since the last save (M77-T4: into a collection of the user's is retired). A dry run saves nothing and
 * says what it would have.
 */
export class SaveStep implements StepExecutor {
  readonly type = "data.save";

  constructor(
    private readonly prisma: PrismaClient,
    /** M46: where an App's files are, for file fields; without it, a file in an item is left out. */
    private readonly filesRoot?: string,
    /** M52: seals an App's encrypted fields. */
    private readonly vault?: CredentialVault,
  ) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const save = input as unknown as SaveInput;
    const result = (await saveEntities(this.prisma, save, context, this.filesRoot, this.vault)) as { saved: number; created: number };
    if (!context.dryRun) return result;
    // A dry run's counts are what a run would save: said first, so "saved 10" isn't read as done.
    const preview = `A dry run: nothing was saved. A run would save ${result.saved}, ${result.created} of them new.`;
    return { preview, ...result };
  }
}

/** data.filter: keeps items matching every condition. */
export class FilterStep implements StepExecutor {
  readonly type = "data.filter";

  execute(input: Record<string, unknown>): Promise<unknown> {
    const { items, where } = input as { items: Item[]; where: Condition[] };
    const kept = items.filter((item) => matchesAll(item, where));
    return Promise.resolve({ items: kept, removed: items.length - kept.length });
  }
}
