import { type DataType } from "@realentity/storm-shared";
import { actionTarget, actOn, type ActedItem } from "./app-data-actions";

const type = {
  key: "id",
  fields: {
    id: { type: "text", required: true, mine: false },
    city: { type: "text", required: false, mine: false },
    address: { type: "text", required: false, mine: false },
    "address.city": { type: "text", required: false, mine: false },
  },
  stages: { field: "status", initial: "new", states: ["new", "applied", "done"], moves: [] },
} as unknown as DataType;

const now = new Date("2026-12-02T10:00:00.000Z");
const item = (over: Partial<ActedItem> = {}): ActedItem => ({ value: { id: "a" }, mine: {}, stage: null, stageDates: {}, ...over });

// M72-T7e: what a data action does to one entity
describe("actOn", () => {
  it("deletes a field's value, what pipelines wrote and what the user set, nothing else", () => {
    const acted = actOn({ kind: "deleteField", type: "T", field: "city" }, type, item({ value: { id: "a", city: "Sofia", other: 1 }, mine: { city: "Varna", note: "x" } }), now);
    expect(acted).toEqual({ next: item({ value: { id: "a", other: 1 }, mine: { note: "x" } }), values: 2 });
    expect(actOn({ kind: "deleteField", type: "T", field: "city" }, type, item({ value: { id: "a", city: "Sofia" } }), now)?.values).toBe(1);
  });

  it("leaves an entity without the field as it is", () => {
    expect(actOn({ kind: "deleteField", type: "T", field: "city" }, type, item(), now)).toBeNull();
  });

  it("keeps a field defined inside the one deleted; deletes one inside it by itself", () => {
    const nested = item({ value: { id: "a", address: { city: "Sofia", street: "Main" } }, mine: { "address.city": "Ruse" } });
    expect(actOn({ kind: "deleteField", type: "T", field: "address" }, type, nested, now)?.next).toEqual({
      ...nested,
      value: { id: "a", address: { city: "Sofia" } },
    });
    expect(actOn({ kind: "deleteField", type: "T", field: "address.city" }, type, nested, now)?.next).toEqual({
      ...nested,
      value: { id: "a", address: { street: "Main" } },
      mine: {},
    });
  });

  it("deletes data the App doesn't define, by its name", () => {
    expect(actOn({ kind: "deleteField", type: "T", field: "legacy" }, type, item({ value: { id: "a", legacy: [1] } }), now)?.next.value).toEqual({ id: "a" });
  });

  it("deletes a stage and every stage date; one with neither stays", () => {
    const staged = item({ stage: "applied", stageDates: { new: "2026-11-01", applied: "2026-11-02", gone: "2026-10-01" } });
    expect(actOn({ kind: "deleteStages", type: "T" }, type, staged, now)).toEqual({ next: item(), values: 1 });
    expect(actOn({ kind: "deleteStages", type: "T" }, type, item({ stageDates: { gone: "2026-10-01" } }), now)?.next.stageDates).toEqual({});
    expect(actOn({ kind: "deleteStages", type: "T" }, type, item(), now)).toBeNull();
  });

  it("moves the items in a stage, or with none of their own, to another; its date only when there is none", () => {
    const applied = item({ stage: "applied", stageDates: { applied: "2026-11-02", done: "2026-11-05" } });
    expect(actOn({ kind: "moveStage", type: "T", from: "applied", to: "done" }, type, applied, now)?.next).toEqual({ ...applied, stage: "done" });
    expect(actOn({ kind: "moveStage", type: "T", from: "applied", to: "new" }, type, applied, now)?.next.stageDates).toEqual({
      applied: "2026-11-02",
      done: "2026-11-05",
      new: now.toISOString(),
    });
    expect(actOn({ kind: "moveStage", type: "T", from: "new", to: "done" }, type, applied, now)).toBeNull();
    expect(actOn({ kind: "moveStage", type: "T", from: null, to: "done" }, type, item(), now)?.next).toMatchObject({ stage: "done", stageDates: { done: now.toISOString() } });
    expect(actOn({ kind: "moveStage", type: "T", from: null, to: "done" }, type, applied, now)).toBeNull();
  });
});

describe("actionTarget", () => {
  it("says what it is about, never a value", () => {
    expect(actionTarget({ kind: "deleteField", type: "Bill", field: "period" })).toBe("Bill.period");
    expect(actionTarget({ kind: "deleteItems", type: "Bill" })).toBe("Bill");
    expect(actionTarget({ kind: "deleteStages", type: "Job" })).toBe("Job stages");
    expect(actionTarget({ kind: "moveStage", type: "Job", from: null, to: "applied" })).toBe("Job: no stage → applied");
  });
});
