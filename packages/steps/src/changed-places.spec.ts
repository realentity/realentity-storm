import { beyondPlaces, changedPlaces } from "./changed-places";
import { applyEdits, type PartEdit } from "./edits";
import { parse, stringify } from "yaml";

const APP = {
  title: "Papers",
  types: {
    Receipt: {
      key: "id",
      stages: { field: "status", states: ["new", "paid"], moves: [{ from: "new", to: ["paid"] }] },
      fields: { id: { type: "text" }, total: { type: "money" }, "shop.name": { type: "text" } },
    },
  },
  pages: [
    { list: "Receipt", columns: ["id", "total"], filters: ["status"] },
    { view: "Receipt", sections: [{ title: "Money", fields: ["total"] }, { title: "Shop", fields: ["shop.name"] }] },
  ],
};
const PIPELINE = {
  title: "Read papers",
  trigger: { schedule: "0 7 * * *" },
  steps: [
    { id: "fetch", type: "email.fetch", with: { sinceDays: 7 } },
    { id: "save", type: "data.save", with: { items: "{{fetch.messages}}", type: "Receipt" } },
  ],
};

/** A part with edits made as edit_part makes them. */
function edited(part: object, ...edits: PartEdit[]): unknown {
  const result = applyEdits(stringify(part), edits);
  if (!result.ok) throw new Error(result.errors.map((e) => `${e.at}: ${e.message}`).join("; "));
  return parse(result.source);
}
const places = (before: unknown, after: unknown) => changedPlaces(before, after).map((c) => `${c.kind} ${c.at}`);
const beyond = (before: unknown, after: unknown, ...allowed: string[]) => beyondPlaces(before, after, allowed).map((c) => `${c.kind} ${c.at}`);

// M72-T6
describe("the places a change touches", () => {
  it("none for the same part, whatever the order of its keys", () => {
    const { title, ...rest } = APP;
    expect(changedPlaces(APP, { ...rest, title })).toEqual([]);
    expect(changedPlaces(PIPELINE, structuredClone(PIPELINE))).toEqual([]);
  });

  it("the smallest place that says it, named as edit_part names it", () => {
    const at = (edit: PartEdit, part: object = APP) => places(part, edited(part, edit));
    expect(at({ op: "add", at: "types.Receipt.fields.vat", value: { type: "money" } })).toEqual(["add types.Receipt.fields.vat"]);
    expect(at({ op: "set", at: "types.Receipt.fields.total.type", value: "number" })).toEqual(["change types.Receipt.fields.total.type"]);
    expect(at({ op: "remove", at: 'types.Receipt.fields["shop.name"]' })).toEqual(['remove types.Receipt.fields["shop.name"]']);
    expect(at({ op: "add", at: "pages[list: Receipt].columns", value: "status" })).toEqual(["add pages[list: Receipt].columns.status"]);
    expect(at({ op: "remove", at: "pages[view: Receipt]" })).toEqual(["remove pages[view: Receipt]"]);
    expect(at({ op: "set", at: "steps.fetch.with.sinceDays", value: 3 }, PIPELINE)).toEqual(["change steps.fetch.with.sinceDays"]);
    expect(at({ op: "add", at: "steps", after: "fetch", value: { id: "sort", type: "data.filter" } }, PIPELINE)).toEqual(["add steps.sort"]);
  });

  it("each place it names is one edit_part finds", () => {
    const after = edited(APP, { op: "set", at: "pages[view: Receipt].sections", value: [] }, { op: "set", at: "types.Receipt.fields.total.type", value: "number" }, { op: "remove", at: "pages[list: Receipt].filters" });
    for (const change of changedPlaces(APP, after)) {
      expect(applyEdits(stringify(APP), [{ op: "set", at: change.at, value: "x" }]).ok).toBe(true);
    }
  });

  it("a list whose elements have no names, or the same ones, is one place; so is another order", () => {
    const moves = { op: "add", at: "types.Receipt.stages.moves", value: { from: "paid", to: ["new"] } } as const;
    expect(places(APP, edited(APP, moves))).toEqual(["change types.Receipt.stages.moves"]);
    expect(places(APP, edited(APP, { op: "set", at: "pages[view: Receipt].sections[0].title", value: "Amount" }))).toEqual(["change pages[view: Receipt].sections"]);
    expect(places({ tags: ["a", "a"] }, { tags: ["a"] })).toEqual(["change tags"]);
    expect(places({ ports: ["80", "22"] }, { ports: ["22", "80"] })).toEqual(["change ports"]);
    expect(places(PIPELINE, { ...PIPELINE, steps: [...PIPELINE.steps].reverse() })).toEqual(["change steps"]);
    // Moved and changed: both.
    const [fetch, save] = PIPELINE.steps;
    expect(places(PIPELINE, { ...PIPELINE, steps: [save, { ...fetch, with: { sinceDays: 1 } }] })).toEqual(["change steps.fetch.with.sinceDays", "change steps"]);
  });

  it("a place covers what is in it, and not what is beside it or around it", () => {
    const after = edited(
      APP,
      { op: "add", at: "types.Receipt.fields.vat", value: { type: "money" } },
      { op: "add", at: "pages[list: Receipt].columns", value: "vat" },
      { op: "set", at: "types.Receipt.fields.total.type", value: "number" },
    );
    expect(beyond(APP, after)).toHaveLength(3);
    expect(beyond(APP, after, "types.Receipt.fields.vat", "pages[list: Receipt].columns")).toEqual(["change types.Receipt.fields.total.type"]);
    expect(beyond(APP, after, "types.Receipt", "pages")).toEqual([]);
    // A name that only starts the same, or a smaller place, covers nothing more.
    expect(beyond(APP, after, "types.Receipt.fields.va", "types.Receipt.fields.total.type.x", "pages[view: Receipt]")).toHaveLength(3);
  });

  it("a place may be written any way edit_part takes it, and be gone or new", () => {
    const step = edited(PIPELINE, { op: "set", at: "steps.fetch.with.sinceDays", value: 3 });
    for (const at of ["steps.fetch", "steps[fetch].with", "steps[0].with.sinceDays", "steps[id: fetch]"]) expect(beyond(PIPELINE, step, at)).toEqual([]);
    expect(beyond(PIPELINE, step, "steps[1]")).toEqual(["change steps.fetch.with.sinceDays"]);
    const removed = edited(PIPELINE, { op: "remove", at: "steps.fetch" });
    expect(beyond(PIPELINE, removed, "steps.fetch")).toEqual([]);
    const added = edited(PIPELINE, { op: "add", at: "steps", value: { id: "tell", type: "notify.telegram" } });
    expect(beyond(PIPELINE, added, "steps.tell")).toEqual([]);
    expect(beyond(PIPELINE, added, "steps.other")).toEqual(["add steps.tell"]);
  });

  it("what isn't a place covers nothing: never the whole part", () => {
    const after = edited(PIPELINE, { op: "set", at: "trigger.schedule", value: "0 8 * * *" });
    for (const at of ["", " ", ".", "nothing.here", "steps[", "trigger..schedule", "steps[]"]) expect(beyond(PIPELINE, after, at)).toEqual(["change trigger.schedule"]);
  });
});
