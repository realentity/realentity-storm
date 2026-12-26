import { parse } from "yaml";
import { applyEdits, parsePlace, type EditsResult } from "./edits";

// M72-U2: edit_part's operations: each one place, classified; nothing else in the part changes.

const APP = `title: Receipts
# what I keep
types:
  Receipt:
    key: number
    fields:
      number: { type: text }
      amount: { type: money } # with the currency
      company.name: { type: text }
pages:
  - list: Receipt
    columns: [number, amount]
  - view: Receipt
    fields: [number]
`;

const PIPELINE = `title: Read receipts
app: Receipts
trigger: manual
steps:
  - id: fetch
    type: email.fetch
    with: { sinceDays: 7 }
  - id: save
    type: data.save
    with: { type: Receipt, items: "{{fetch.messages}}" }
`;

function ok(result: EditsResult) {
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result;
}

/** The part with one place put back as it was: what an edit changed elsewhere would still differ. */
function without(source: string, path: (string | number)[]): unknown {
  const value = parse(source) as Record<string, unknown>;
  let node: Record<string | number, unknown> = value;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, unknown>;
  const last = path.at(-1)!;
  if (Array.isArray(node)) node.splice(last as number, 1);
  else delete node[last];
  return value;
}

describe("applyEdits", () => {
  it("set: a place that is there gets a new value, a change; nothing else in the part changes", () => {
    const result = ok(applyEdits(PIPELINE, [{ op: "set", at: "steps.fetch.with.sinceDays", value: 30 }]));
    expect(result.applied).toEqual([{ at: "steps.fetch.with.sinceDays", kind: "change", path: ["steps", 0, "with", "sinceDays"], before: 7, value: 30 }]);
    expect((parse(result.source) as { steps: { with: { sinceDays: number } }[] }).steps[0].with.sinceDays).toBe(30);
    expect(without(result.source, result.applied[0].path)).toEqual(without(PIPELINE, result.applied[0].path));
  });

  it("add: a new key of a map, an add; the part's comments stay", () => {
    const result = ok(applyEdits(APP, [{ op: "add", at: "types.Receipt.fields.vat", value: { type: "money" } }]));
    expect(result.applied).toMatchObject([{ kind: "add", path: ["types", "Receipt", "fields", "vat"], value: { type: "money" } }]);
    expect(result.source).toContain("# what I keep");
    expect(result.source).toContain("# with the currency");
    expect(without(result.source, result.applied[0].path)).toEqual(parse(APP));
  });

  it("add into a list: at its end, or after one of its elements; a page picked by its kind and type", () => {
    const end = ok(applyEdits(APP, [{ op: "add", at: "pages[list: Receipt].columns", value: "vat" }]));
    expect(end.applied).toMatchObject([{ kind: "add", path: ["pages", 0, "columns", 2] }]);
    expect((parse(end.source) as { pages: { columns: string[] }[] }).pages[0].columns).toEqual(["number", "amount", "vat"]);
    expect(without(end.source, end.applied[0].path)).toEqual(parse(APP));

    const step = { id: "check", type: "data.alert", with: {} };
    const after = ok(applyEdits(PIPELINE, [{ op: "add", at: "steps", value: step, after: "fetch" }]));
    expect((parse(after.source) as { steps: { id: string }[] }).steps.map((s) => s.id)).toEqual(["fetch", "check", "save"]);
    expect(after.applied).toMatchObject([{ kind: "add", path: ["steps", 1] }]);
  });

  it("remove: a place that is there, gone; an element of a list by its name, a key with a dot quoted", () => {
    const result = ok(
      applyEdits(APP, [
        { op: "remove", at: "pages[list: Receipt].columns[amount]" },
        { op: "remove", at: 'types.Receipt.fields["company.name"]' },
      ]),
    );
    expect(result.applied).toEqual([
      { at: "pages[list: Receipt].columns[amount]", kind: "remove", path: ["pages", 0, "columns", 1], before: "amount" },
      { at: 'types.Receipt.fields["company.name"]', kind: "remove", path: ["types", "Receipt", "fields", "company.name"], before: { type: "text" } },
    ]);
    const app = parse(result.source) as { types: { Receipt: { fields: object } }; pages: { columns?: string[] }[] };
    expect(Object.keys(app.types.Receipt.fields)).toEqual(["number", "amount"]);
    expect(app.pages[0].columns).toEqual(["number"]);
  });

  it("each edit on the part as the ones before it left it", () => {
    const result = ok(
      applyEdits(PIPELINE, [
        { op: "add", at: "steps.fetch.with.mailbox", value: "Receipts" },
        { op: "set", at: "steps.fetch.with.mailbox", value: "Bills" },
      ]),
    );
    expect(result.applied.map((a) => a.kind)).toEqual(["add", "change"]);
    expect((parse(result.source) as { steps: { with: Record<string, unknown> }[] }).steps[0].with).toEqual({ sinceDays: 7, mailbox: "Bills" });
  });

  it("an edit that doesn't apply says why and what is there; then none is applied", () => {
    const result = applyEdits(APP, [
      { op: "add", at: "types.Receipt.fields.vat", value: { type: "money" } },
      { op: "set", at: "types.Receipt.fields.vta", value: { type: "money" } },
      { op: "add", at: "types.Receipt.fields.amount", value: { type: "number" } },
      { op: "remove", at: "pages[list: Bill]" },
      { op: "set", at: "pages[list: Receipt].columns[2]", value: "x" },
      { op: "set", at: "types.Receipt.key" },
    ]);
    expect(result).toEqual({
      ok: false,
      errors: [
        { at: "types.Receipt.fields.vta", message: 'no "vta" in types.Receipt.fields (there are: number, amount, company.name, vat)' },
        { at: "types.Receipt.fields.amount", message: "types.Receipt.fields.amount is already there: set it, or add a new place inside it" },
        { at: "pages[list: Bill]", message: "no list: Bill in pages (there are: list: Receipt, view: Receipt)" },
        { at: "pages[list: Receipt].columns[2]", message: "pages[list: Receipt].columns has 2 element(s): no [2]" },
        { at: "types.Receipt.key", message: "set needs a value" },
      ],
    });
  });

  it("two elements of a list by the same name: picked by index", () => {
    const twice = `${APP}  - list: Receipt\n    columns: [amount]\n`;
    expect(applyEdits(twice, [{ op: "remove", at: "pages[list: Receipt]" }])).toEqual({
      ok: false,
      errors: [{ at: "pages[list: Receipt]", message: "2 elements of pages are list: Receipt: pick one by its index, e.g. pages[0]" }],
    });
    expect(ok(applyEdits(twice, [{ op: "remove", at: "pages[2]" }])).applied).toMatchObject([{ kind: "remove", path: ["pages", 2] }]);
  });

  it("a part that isn't YAML, or a place that isn't said, is refused", () => {
    expect(applyEdits("a: [", [{ op: "remove", at: "a" }])).toMatchObject({ ok: false, errors: [{ at: "", message: expect.stringContaining("isn't valid YAML") as unknown }] });
    expect(applyEdits(APP, [{ op: "remove", at: " " }])).toMatchObject({ ok: false, errors: [{ message: expect.stringContaining("say where") as unknown }] });
    expect(applyEdits(APP, [{ op: "set", at: "title.first", value: "x" }])).toMatchObject({ ok: false, errors: [{ message: "title is a value, not a map or a list" }] });
  });
});

describe("parsePlace", () => {
  it("names between dots, a quoted key, a list's element by index, by a key's value or by its name", () => {
    expect(parsePlace('types.Job.fields["company.name"]')).toEqual([{ key: "types" }, { key: "Job" }, { key: "fields" }, { by: null, value: "company.name" }]);
    expect(parsePlace("pages[list: Receipt].columns[0]")).toEqual([{ key: "pages" }, { by: "list", value: "Receipt" }, { key: "columns" }, { index: 0 }]);
    expect(parsePlace("steps[fetch].with")).toEqual([{ key: "steps" }, { by: null, value: "fetch" }, { key: "with" }]);
    expect(() => parsePlace("types..Job")).toThrow("a name is missing between dots");
    expect(() => parsePlace("pages[list: Receipt")).toThrow("a [ isn't closed");
  });
});
