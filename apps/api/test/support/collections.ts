import { type PrismaClient } from "@realentity/storm-db";
import { titleFromAcronym } from "@realentity/storm-shared";

/** M74-T6d2: the id of the user's collection of this acronym, made as a run's first write makes it (its title from it). */
export async function collectionOf(client: PrismaClient, userId: string, acronym: string): Promise<string> {
  const collection = await client.collection.upsert({
    where: { userId_acronym: { userId, acronym } },
    create: { userId, acronym, title: titleFromAcronym(acronym) },
    update: {},
  });
  return collection.collectionId;
}
