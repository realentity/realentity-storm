import { appTypes, dataItems, type AppPartIds, type Db, type Owner } from "@realentity/storm-db";
import { type ReadItems } from "@realentity/storm-steps";

/**
 * M72-T7e: an App's saved data for `dataIssues`, a batch at a time (M74-T5a: through its resolver; M74-T5b1: its types'
 * ids taken once, at the first read). A type the App doesn't have has none.
 */
export function readItems(db: Db, owner: Owner, appId: string): ReadItems {
  let ids: Promise<AppPartIds> | undefined;
  return async function* (type) {
    ids ??= appTypes.ids(db, owner, { kind: "app", id: appId });
    const typeId = (await ids).tryType(type);
    if (typeId === null) return;
    for await (const items of dataItems.batches(db, owner, { typeId })) {
      yield items.map(({ type, key, value, mine, stage, stageDates }) => ({ type, key, stage, value, mine, stageDates }));
    }
  };
}
