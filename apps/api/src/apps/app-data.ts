import { dataItems, type Db, type Owner } from "@realentity/storm-db";
import { type ReadItems } from "@realentity/storm-steps";

/** M72-T7e: an App's saved data for `dataIssues`, a batch at a time (M74-T5a: through its resolver). */
export function readItems(db: Db, owner: Owner, appId: string): ReadItems {
  return async function* (type) {
    for await (const items of dataItems.batches(db, owner, { appId, type })) {
      yield items.map(({ type, key, value, mine, stage, stageDates }) => ({ type, key, stage, value, mine, stageDates }));
    }
  };
}
