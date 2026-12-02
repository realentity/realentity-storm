import { canonicalJson, deleteAt, entityValueAt, setAt, type DataAction, type DataType } from "@realentity/storm-shared";

/** An entity as stored, as far as a data action changes it. */
export interface ActedItem {
  value: Record<string, unknown>;
  mine: Record<string, unknown>;
  stage: string | null;
  stageDates: Record<string, string>;
}

/** What a data action does to one entity: null when nothing; `values`: how many of its places held what it deletes. */
export type Acted = { next: ActedItem; values: number } | null;

/**
 * M72-T7e: one entity as a data action leaves it (deleteItems deletes it whole, so it isn't here). A field's values go
 * from what pipelines wrote and from what the user set; a field defined inside it stays (`address` goes,
 * `address.city` stays). Stage data: the stage and every date. A move: the stage, and its date only when it has none.
 */
export function actOn(action: Exclude<DataAction, { kind: "deleteItems" }>, type: DataType, item: ActedItem, now: Date): Acted {
  switch (action.kind) {
    case "deleteField": {
      const inner = Object.keys(type.fields).filter((name) => name.startsWith(`${action.field}.`));
      const value = withoutField(item.value, action.field, inner);
      const mine = { ...item.mine };
      delete mine[action.field];
      const values = Number(!same(value, item.value)) + Number(!same(mine, item.mine));
      return values === 0 ? null : { next: { ...item, value, mine }, values };
    }
    case "deleteStages":
      if (item.stage === null && Object.keys(item.stageDates).length === 0) return null;
      return { next: { ...item, stage: null, stageDates: {} }, values: 1 };
    case "moveStage":
      if (item.stage !== action.from) return null;
      return { next: { ...item, stage: action.to, stageDates: { ...item.stageDates, [action.to]: item.stageDates[action.to] ?? now.toISOString() } }, values: 1 };
  }
}

function withoutField(value: Record<string, unknown>, field: string, inner: string[]): Record<string, unknown> {
  const next = structuredClone(value);
  const kept = inner.map((name) => [name, entityValueAt(next, name)] as const).filter(([, v]) => v !== undefined);
  deleteAt(next, field);
  for (const [name, v] of kept) setAt(next, name, v);
  return next;
}

function same(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** What an action is about, as its history says it. */
export function actionTarget(action: DataAction): string {
  switch (action.kind) {
    case "deleteField":
      return `${action.type}.${action.field}`;
    case "deleteItems":
      return action.type;
    case "deleteStages":
      return `${action.type} stages`;
    case "moveStage":
      return `${action.type}: ${action.from ?? "no stage"} → ${action.to}`;
  }
}
