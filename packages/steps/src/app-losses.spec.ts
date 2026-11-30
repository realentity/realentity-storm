import { AppDefinitionSchema } from "@realentity/storm-shared";
import { appChanges } from "./app-diff";
import { appLosses, typesChanged, type StoredEntity } from "./app-losses";

const STAGES = { field: "status", initial: "new", states: ["new", "doing", "done"], moves: [{ from: "new", to: ["doing"] }, { from: "doing", to: ["done"] }] };
const FIELDS = {
  name: { type: "text", required: true },
  size: { type: "text" },
  level: { type: "enum", values: ["low", "high"] },
  notes: { type: "text", mine: true },
};
const app = (type: object = {}, extra: object = {}) =>
  AppDefinitionSchema.parse({ name: "Tasks", types: { Task: { key: "name", stages: STAGES, fields: FIELDS, ...type } }, ...extra });
const { stages: _, ...UNSTAGED } = { key: "name", stages: STAGES, fields: FIELDS };
const entity = (value: object, mine: object = {}, stage: string | null = "new"): StoredEntity => ({ value, mine, stage });
const stored = {
  Task: [
    entity({ name: "a", size: "10", level: "low" }, { notes: "mine" }, "doing"),
    entity({ name: "b", size: "big", level: "high" }, { size: "12" }, "doing"),
    entity({ name: "c", size: "" }, { size: "7" }, "done"),
    entity({ name: "d" }, {}, null),
  ],
};
const losses = (after: ReturnType<typeof app>, before = app()) => appLosses(before, after, stored);
const without = (field: keyof typeof FIELDS) => Object.fromEntries(Object.entries(FIELDS).filter(([name]) => name !== field));

// M72-T6
describe("what a version of an App takes away", () => {
  it("each change is an add, a change or a remove", () => {
    const after = app({ fields: { ...without("size"), due: { type: "date" }, level: { type: "enum", values: ["low"] } } });
    expect(appChanges(app(), after).map((c) => [c.kind, c.line])).toEqual([
      ["remove", "Task.size removed"],
      ["change", "Task.level: enum (low, high) → enum (low)"],
      ["add", "Task.due added (date)"],
    ]);
  });

  it("nothing for what is added, or changed without a value lost", () => {
    expect(losses(app({ fields: { ...FIELDS, due: { type: "date" } } }))).toEqual([]);
    expect(losses(app({ fields: { ...FIELDS, size: { type: "text", label: "Size" } } }))).toEqual([]);
    expect(losses(app({ stages: { ...STAGES, moves: [...STAGES.moves, { from: "done", to: ["new"] }] } }))).toEqual([]);
    expect(typesChanged(app(), app({ fields: { ...FIELDS, due: { type: "date" } } }))).toEqual([]);
  });

  it("a field removed: its values unseen, those a pipeline wrote lost when one saves the item again", () => {
    expect(losses(app({ fields: without("size") }))).toEqual([
      "Task.size removed: 3 items have a value, no longer shown and not moved to another field; what a pipeline wrote (2) is lost when one saves it again",
    ]);
    // Only typed by the user: kept.
    expect(losses(app({ fields: without("notes") }))).toEqual(["Task.notes removed: 1 item has a value, no longer shown and not moved to another field"]);
    // Renamed: the new field starts without them.
    const { size, ...rest } = FIELDS;
    expect(losses(app({ fields: { ...rest, weight: size } }))).toEqual([expect.stringContaining("not moved to another field")]);
  });

  it("a removal is always said, also when nothing is saved", () => {
    expect(appLosses(app(), app({ fields: without("size") }), {})).toEqual(["Task.size removed"]);
    const pages = [{ list: "Task", columns: ["name"] }];
    expect(losses(app(), app({}, { pages }))).toEqual(["list page of Task removed"]);
  });

  it("a stage removed with items in it: they stay there; all of them removed: lost when a pipeline saves one again", () => {
    const shorter = app({ stages: { ...STAGES, states: ["new", "done"], moves: [{ from: "new", to: ["done"] }] } });
    expect(losses(shorter)).toEqual(["Task stage doing removed: 2 items are in it and stay there: no move leads out of it"]);
    expect(losses(AppDefinitionSchema.parse({ name: "Tasks", types: { Task: UNSTAGED } }))).toEqual([
      "Task stages removed (new, doing, done): the stage of 3 items is no longer shown, and is lost when a pipeline saves one again",
    ]);
  });

  it("a type removed, and its key changed", () => {
    const other = { key: "name", fields: { name: { type: "text" } } };
    const both = AppDefinitionSchema.parse({ name: "Tasks", types: { Task: UNSTAGED, Tag: other } });
    expect(losses(AppDefinitionSchema.parse({ name: "Tasks", types: { Tag: other } }), both)).toEqual([
      "type Task removed: 4 items no longer shown, nor read by pipelines; kept",
    ]);
    expect(losses(app({ key: "size" }))).toEqual(["Task key: name → size: 4 items keep their old key: one saved again may be added a second time"]);
  });

  it("a field whose values no longer fit: only those that fitted before", () => {
    expect(losses(app({ fields: { ...FIELDS, level: { type: "enum", values: ["low"] } } }))).toEqual([
      "Task.level: enum (low, high) → enum (low): 1 item has a value that no longer fits",
    ]);
    // Over what the pipeline wrote ("big"), the user typed 12: that is its value.
    expect(losses(app({ fields: { ...FIELDS, size: { type: "number" } } }))).toEqual([]);
    const number = app({ fields: { ...FIELDS, size: { type: "number" } } });
    const odd = { Task: [entity({ name: "x", size: "big" })] };
    expect(appLosses(app(), number, odd)).toEqual(["Task.size: text → number: 1 item has a value that no longer fits"]);
    expect(appLosses(number, app({ fields: { ...FIELDS, size: { type: "date" } } }), odd)).toEqual([]);
    // One value is read as a list of text (M65).
    expect(losses(app({ fields: { ...FIELDS, size: { type: "list", of: "text" } } }))).toEqual([]);
  });

  it("a field that becomes mine: lost where only a pipeline wrote it, unless pipelines don't write the type", () => {
    const mine = { ...FIELDS, size: { type: "text", mine: true } };
    expect(losses(app({ fields: mine }))).toEqual(["Task.size: text → text mine: 1 item has a value only a pipeline wrote, lost when one saves it again"]);
    expect(losses(app({ fields: mine, mine: true }))).toEqual([]);
  });

  it("a ref to another type: its values point at the old one", () => {
    const named = { key: "name", fields: { name: { type: "text" } } };
    const of = (to: string) =>
      AppDefinitionSchema.parse({ name: "Tasks", types: { Task: { key: "name", fields: { name: { type: "text" }, for: { type: "ref", to } } }, Tag: named, Area: named } });
    expect(appLosses(of("Tag"), of("Area"), { Task: [entity({ name: "a", for: "home" }), entity({ name: "b" })] })).toEqual([
      "Task.for: to changed: 1 item points at Tag, not Area",
    ]);
  });
});
