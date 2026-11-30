import { AppDefinitionSchema, type DataChoices } from "@realentity/storm-shared";
import { changeItems, planData, typesTouched, type DataPlan, type StoredData, type StoredItem } from "./app-data";
import { appChanges } from "./app-diff";

/** A file of an entity's field; no key: no entity's yet. */
interface StoredFile {
  id: string;
  type: string;
  field: string;
  key: string | null;
}

const NOW = "2026-11-30T12:00:00.000Z";
const STAGES = { field: "status", initial: "new", states: ["new", "doing", "done"], moves: [{ from: "new", to: ["doing"] }, { from: "doing", to: ["done"] }] };
const FIELDS = {
  name: { type: "text", required: true },
  size: { type: "text" },
  level: { type: "enum", values: ["low", "high"] },
  notes: { type: "text", mine: true },
};
type Definition = ReturnType<typeof AppDefinitionSchema.parse>;
const types = (all: object, extra: object = {}): Definition => AppDefinitionSchema.parse({ name: "Tasks", types: all, ...extra });
const task = (type: object = {}, extra: object = {}) => types({ Task: { key: "name", stages: STAGES, fields: FIELDS, ...type } }, extra);
/** A type of only these fields, besides its key. */
const only = (fields: object, more: object = {}) => ({ key: "name", fields: { name: { type: "text" }, ...fields }, ...more });
const stagesOf = (states: string[], initial = states[0]) => ({ ...STAGES, initial, states, moves: [{ from: states[0], to: [states[1]] }] });

const item = (key: string, value: object = {}, mine: object = {}, more: Partial<StoredItem> = {}): StoredItem => ({
  id: `id-${more.type ?? "Task"}-${key}`,
  type: "Task",
  key,
  value: { name: key, ...value },
  mine: { ...mine },
  stage: null,
  stageDates: {},
  ...more,
});
const [F1, F2, F3, F4, F9] = [1, 2, 3, 4, 9].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
const file = (id: string, field: string, key: string | null, type = "Task"): StoredFile => ({ id, type, field, key });
const ref = (id: string) => ({ id, name: `${id}.pdf`, mime: "application/pdf", size: 1 });

/** The data as the api keeps it, `size` items at a time. */
class Store implements StoredData {
  readonly items: StoredItem[];
  readonly files: StoredFile[];

  constructor(
    items: StoredItem[],
    files: StoredFile[],
    private readonly size: number,
  ) {
    [this.items, this.files] = [structuredClone(items), structuredClone(files)];
  }

  counts(names: readonly string[]) {
    return Promise.resolve(new Map(names.map((name) => [name, this.items.filter((i) => i.type === name).length])));
  }

  fileCounts(names: readonly string[]) {
    return Promise.resolve(this.files.filter((f) => f.key !== null && names.includes(f.type)).map(({ type, field }) => ({ type, field, count: 1 })));
  }

  async *batches(type: string) {
    const keys = this.items.filter((i) => i.type === type).map((i) => i.key);
    for (let i = 0; i < keys.length; i += this.size) {
      const batch = keys.slice(i, i + this.size).map((key) => this.items.find((item) => item.type === type && item.key === key)!);
      const given = structuredClone(batch);
      yield await Promise.resolve(batch);
      // What it is given is never changed.
      expect(batch).toEqual(given);
    }
  }

  filesOf(type: string, field: string, keys: readonly string[]) {
    return Promise.resolve(this.files.flatMap(({ id, key, ...f }) => (f.type === type && f.field === field && key !== null && keys.includes(key) ? [{ id, key }] : [])));
  }

  /** What the api does with a plan. */
  async write(made: DataPlan) {
    const items = new Set<string>();
    const [files, gone] = [new Set<StoredFile>(), new Set<StoredFile>()];
    for (const { change, seen } of made.changes) {
      const again = await changeItems(change, this, (changed, moved) => {
        for (const item of changed) {
          items.add(item.id);
          this.items[this.items.findIndex((i) => i.id === item.id)] = item;
        }
        for (const { id, key, field, to } of moved) {
          const file = this.files.find((f) => f.id === id && f.type === change.stored && f.field === field && f.key === key);
          if (file) files.add(Object.assign(file, { field: to }));
        }
        return Promise.resolve();
      });
      expect(again.same(seen)).toBe(true);
    }
    for (const { type, field, to } of made.fileFields) {
      for (const file of this.files.filter((f) => f.type === type && f.field === field)) {
        if (to !== null && file.key === null) files.add(Object.assign(file, { field: to }));
        else gone.add(file);
      }
    }
    for (const { from, to } of made.movedTypes) {
      // Those that were changed are under it already.
      for (const item of this.items.filter((i) => i.type === from)) items.add(Object.assign(item, { type: to }).id);
      for (const file of this.files.filter((f) => f.type === from)) files.add(Object.assign(file, { type: to }));
    }
    for (const type of made.deletedTypes) for (const file of this.files.filter((f) => f.type === type)) gone.add(file);
    return {
      items: this.items.filter((i) => items.has(i.id)),
      files: this.files.filter((f) => files.has(f) && !gone.has(f)),
      deletedFiles: this.files.filter((f) => gone.has(f)).map((f) => f.id),
    };
  }
}

const planned = async (size: number, before: Definition, after: Definition, items: StoredItem[], choices: DataChoices, files: StoredFile[]) => {
  const store = new Store(items, files, size);
  const made = await planData(before, after, store, choices, NOW);
  // It only reads.
  expect({ items: store.items, files: store.files }).toEqual({ items, files });
  return { ...made, ...(await store.write(made)) };
};

const plan = async (before: Definition, after: Definition, items: StoredItem[] = [], choices: DataChoices = {}, files: StoredFile[] = []) => {
  const made = await planned(500, before, after, items, choices, files);
  // The same one item at a time.
  expect(await planned(1, before, after, items, choices, files)).toEqual(made);
  return { ...made, of: (key: string) => made.items.find((i) => i.key === key) };
};

// M72-T6, T7
describe("what a version of an App does to its data", () => {
  it("each change is an add, a change or a remove; only what removes or changes a part needs the data", () => {
    const { size: _, ...rest } = FIELDS;
    const after = task({ fields: { ...rest, due: { type: "date" }, level: { type: "enum", values: ["low"] } } });
    expect(appChanges(task(), after).map((c) => [c.kind, c.line])).toEqual([
      ["remove", "Task.size removed"],
      ["change", "Task.level: enum (low, high) → enum (low)"],
      ["add", "Task.due added (date)"],
    ]);
    expect(typesTouched(task(), after)).toEqual(["Task"]);
    expect(typesTouched(task(), task({ fields: { ...FIELDS, due: { type: "date" } } }))).toEqual([]);
    const tag = only({});
    expect(typesTouched(types({ Tag: tag }), types({ Tag: tag, Area: tag }))).toEqual([]);
    expect(typesTouched(types({ Tag: tag }), types({ Area: tag })).sort()).toEqual(["Area", "Tag"]);
  });

  it("nothing for what is added, or changed without a value affected", async () => {
    const items = [item("a", { size: "10" }, {}, { stage: "doing" })];
    for (const after of [
      task({ fields: { ...FIELDS, due: { type: "date" } } }),
      task({ fields: { ...FIELDS, size: { type: "text", label: "Size" } } }),
      task({ stages: { ...STAGES, moves: [...STAGES.moves, { from: "done", to: ["new"] }] } }),
    ]) {
      expect((await plan(task(), after, items))).toMatchObject({ ask: [], lines: [], deletes: false, items: [], files: [], deletedFiles: [], deletedTypes: [] });
    }
  });

  it("a removal is said though nothing is saved", async () => {
    const { size: _, ...rest } = FIELDS;
    expect((await plan(task(), task({ fields: rest })))).toMatchObject({ ask: [], lines: ["Task.size removed"], deletes: false });
    expect((await plan(task({}, { pages: [{ list: "Task", columns: ["name"] }] }), task())).lines).toEqual(["list page of Task removed"]);
  });

  describe("a removed field", () => {
    const before = types({ Task: only({ size: { type: "text" }, scan: { type: "file" } }) });

    it("its values go, the user's and a pipeline's, with its files; nothing else of the item", async () => {
      const items = [
        item("a", { size: "10", extra: "kept" }, { size: "12" }, { stage: "x", stageDates: { x: NOW } }),
        item("b", { size: "", scan: ref(F1) }),
        item("c", {}, { scan: ref(F2) }),
      ];
      const made = await plan(before, types({ Task: only({}) }), items, {}, [file(F1, "scan", "b"), file(F2, "scan", "c"), file(F3, "scan", null)]);
      expect(made).toMatchObject({
        ask: [],
        deletes: true,
        lines: ["Task.size removed: values of 1 item deleted permanently", "Task.scan removed: values of 2 items deleted permanently, with 2 files"],
      });
      expect(made.of("a")).toEqual({ ...items[0], value: { name: "a", extra: "kept" }, mine: {} });
      expect([made.of("b")?.value, made.of("c")?.mine]).toEqual([{ name: "b" }, {}]);
      expect(made.deletedFiles.sort()).toEqual([F1, F2, F3]);
    });

    it("nested: only what no field names now, and what held it when it is empty", async () => {
      const nested = types({ Task: only({ address: { type: "list" }, "shop.name": { type: "text" } }) });
      const now = types({ Task: only({ "address.city": { type: "text" } }) });
      const made = await plan(nested, now, [item("a", { address: { city: "Sofia", zip: "1000" }, shop: { name: "Northwind" } }), item("b", { shop: { name: "Contoso", url: "kept" } })], {
        "Task.address": null,
        "Task.shop.name": null,
      });
      expect(made.of("a")?.value).toEqual({ name: "a", address: { city: "Sofia" } });
      expect(made.of("b")?.value).toEqual({ name: "b", shop: { url: "kept" } });
    });

    it("asked whether it moves when a field added can take it: with no answer, nothing is sure", async () => {
      const after = types({ Task: only({ scan: { type: "file" }, weight: { type: "text" }, count: { type: "number" }, when: { type: "date" } }) });
      const made = await plan(before, after, [item("a", { size: "10" }), item("b", { size: "big" })]);
      expect(made.ask).toEqual([
        {
          id: "Task.size",
          line: "Task.size removed: 2 items have a value",
          them: "the values",
          // Nothing it holds is a date.
          to: [
            { value: "weight", label: "Task.weight" },
            { value: "count", label: "Task.count" },
          ],
          canDelete: true,
        },
      ]);
      expect(made.lines).toEqual(["Task.size removed: 2 items have a value; Save asks whether to move these values to Task.weight or Task.count, or delete them"]);
      // One that wasn't offered is no answer.
      for (const choice of ["when", "scan", "name", "constructor", ""]) expect((await plan(before, after, [item("a", { size: "10" })], { "Task.size": choice })).ask).toHaveLength(1);
      const gone = await plan(before, after, [item("a", { size: "10" })], { "Task.size": null });
      expect(gone).toMatchObject({ ask: [], lines: ["Task.size removed: values of 1 item deleted permanently"] });
    });

    it("moved: the user's stay the user's; one that doesn't fit goes; one there already stays, and the old one goes", async () => {
      const after = types({ Task: only({ scan: { type: "file" }, count: { type: "number" } }) });
      const items = [
        item("a", { size: "10" }, { size: "12" }),
        item("b", { size: "big" }),
        item("c", { size: "7", count: 5 }),
        item("d", { size: "8" }, { count: 6 }),
        item("e"),
      ];
      const made = await plan(before, after, items, { "Task.size": "count" });
      expect(made).toMatchObject({
        ask: [],
        deletes: true,
        lines: [
          "Task.size → Task.count: values of 1 item moved",
          "Task.size → Task.count: values of 1 item don't fit, deleted permanently",
          "Task.size → Task.count: 2 items already have a value there; their old values are deleted permanently",
        ],
      });
      expect(made.items.map((i) => [i.key, i.value, i.mine])).toEqual([
        ["a", { name: "a", count: 10 }, { count: 12 }],
        ["b", { name: "b" }, {}],
        ["c", { name: "c", count: 5 }, {}],
        ["d", { name: "d" }, { count: 6 }],
      ]);
    });

    it("moved whole: a long text isn't cut, a time isn't lost, a number is text there", async () => {
      const long = "x".repeat(3000);
      const was = types({ Task: only({ a: { type: "longtext" }, b: { type: "datetime" }, c: { type: "number" } }) });
      const now = types({ Task: only({ d: { type: "text" }, e: { type: "date" }, f: { type: "longtext" } }) });
      const made = await plan(was, now, [item("x", { a: long, b: NOW, c: 7 })], { "Task.a": "d", "Task.b": "e", "Task.c": "f" });
      expect(made.of("x")?.value).toEqual({ name: "x", d: long, e: NOW, f: "7" });
      expect(made.deletes).toBe(false);
    });

    it("moved to a field of mine: a pipeline's becomes the user's where they have none", async () => {
      const after = types({ Task: only({ scan: { type: "file" }, weight: { type: "text", mine: true } }) });
      const made = await plan(before, after, [item("a", { size: "10" }), item("b", { size: "10" }, { size: "12" })], { "Task.size": "weight" });
      expect(made.of("a")).toMatchObject({ value: { name: "a" }, mine: { weight: "10" } });
      expect(made.of("b")).toMatchObject({ value: { name: "b", weight: "10" }, mine: { weight: "12" } });
      expect(made.deletes).toBe(false);
    });

    it("each field takes one removed field's only; all are read before any is moved", async () => {
      const was = types({ Task: only({ a: { type: "text" }, b: { type: "text" } }) });
      const now = types({ Task: only({ c: { type: "text" }, d: { type: "text" } }) });
      const items = [item("x", { a: "1", b: "2" })];
      expect((await plan(was, now, items, { "Task.a": "c", "Task.b": "c" })).ask.map((a) => a.id)).toEqual(["Task.b"]);
      expect((await plan(was, now, items, { "Task.a": "d", "Task.b": "c" })).of("x")?.value).toEqual({ name: "x", d: "1", c: "2" });
      // One that is in the other's place: city takes what was in address, and address.zip goes.
      const nested = types({ Task: only({ "address.city": { type: "text" }, "address.zip": { type: "text" } }) });
      const flat = types({ Task: only({ address: { type: "text" } }) });
      const made = await plan(nested, flat, [item("y", { address: { city: "Sofia", zip: "1000" } })], { "Task.address.city": "address", "Task.address.zip": null });
      expect(made.of("y")?.value).toEqual({ name: "y", address: "Sofia" });
    });

    it("files move with their item's value, an image to a file, never a file to an image; one whose value goes is deleted", async () => {
      const was = types({ Task: only({ photo: { type: "image" }, doc: { type: "file" } }) });
      const now = types({ Task: only({ any: { type: "file" }, picture: { type: "image" } }) });
      const items = [item("a", { photo: ref(F1) }), item("b", { photo: ref(F2), any: ref(F9) }), item("c", {}, { doc: ref(F3) })];
      const files = [file(F1, "photo", "a"), file(F2, "photo", "b"), file(F3, "doc", "c"), file(F4, "photo", null), file(F9, "any", "b")];
      const asked = await plan(was, now, items, {}, files);
      expect(asked.ask.map((a) => [a.id, a.to.map((t) => t.value)])).toEqual([
        ["Task.photo", ["any", "picture"]],
        ["Task.doc", ["any"]],
      ]);
      const made = await plan(was, now, items, { "Task.photo": "any", "Task.doc": null }, files);
      expect(made.lines).toEqual([
        "Task.photo → Task.any: values of 1 item moved",
        "Task.photo → Task.any: 1 item already has a value there; its old value is deleted permanently, with 1 file",
        "Task.doc removed: values of 1 item deleted permanently, with 1 file",
      ]);
      expect(made.files.map((f) => [f.id, f.field])).toEqual([
        [F1, "any"],
        [F4, "any"],
      ]);
      expect(made.deletedFiles.sort()).toEqual([F2, F3]);
      expect(made.of("a")?.value).toEqual({ name: "a", any: ref(F1) });
    });

    it("never moves an encrypted value, a credential to another host, nor a ref to another type; plain text may be encrypted", async () => {
      const sealed = { $sealed: { at: "x", ciphertext: "y" } };
      const credential = (host: string) => ({ type: "credential", for: host });
      const id = "1b671a64-40d5-491e-99b0-da01e8a64ba1";
      const offered = async (from: object, to: object, value: unknown) => {
        const of = (field: object, name: string) => types({ Task: only({ [name]: field }, { mine: true }), Tag: only({}), Area: only({}) });
        return (await plan(of(from, "old"), of(to, "fresh"), [item("a", { old: value })])).ask.length === 1;
      };
      expect(await offered({ type: "text", encrypted: true }, { type: "text", encrypted: true }, sealed)).toBe(false);
      expect(await offered({ type: "text", encrypted: true }, { type: "longtext" }, sealed)).toBe(false);
      expect(await offered({ type: "text" }, { type: "text", encrypted: true }, "plain")).toBe(true);
      expect(await offered(credential("api.example.com"), credential("api.example.com"), id)).toBe(true);
      expect(await offered(credential("api.example.com"), credential("other.example.com"), id)).toBe(false);
      expect(await offered(credential("api.example.com"), { type: "text" }, id)).toBe(false);
      expect(await offered({ type: "text" }, credential("api.example.com"), id)).toBe(false);
      expect(await offered({ type: "ref", to: "Tag" }, { type: "ref", to: "Tag" }, "a")).toBe(true);
      expect(await offered({ type: "ref", to: "Tag" }, { type: "ref", to: "Area" }, "a")).toBe(false);
      expect(await offered({ type: "ref", to: "Tag" }, { type: "text" }, "a")).toBe(false);
      expect(await offered({ type: "text" }, { type: "file" }, "a")).toBe(false);

      const was = types({ Task: only({ token: { type: "text", encrypted: true } }) });
      expect((await plan(was, types({ Task: only({}) }), [item("a", { token: sealed })])).lines).toEqual(["Task.token removed: encrypted values of 1 item deleted permanently"]);
    });
  });

  it("a key renamed with its values keeps the items' keys; without them, or changed to another field, it is said", async () => {
    const keyed = (key: string, fields: object) => types({ Task: { key, fields } });
    const was = keyed("id", { id: { type: "text" }, size: { type: "text" } });
    const now = keyed("code", { code: { type: "text" }, size: { type: "text" } });
    const old = "Task key: id → code: 1 item keeps its old key: one saved again may be added a second time";
    const items = [{ ...item("7"), value: { id: "7", size: "1" } }];
    expect((await plan(was, now, items, { "Task.id": "code" }))).toMatchObject({ lines: ["Task.id → Task.code: values of 1 item moved"], items: [{ key: "7", value: { code: "7" } }] });
    expect((await plan(was, now, items, { "Task.id": null })).lines).toContain(old);
    // "007" isn't 7: it would be added again.
    const number = keyed("code", { code: { type: "number" }, size: { type: "text" } });
    expect((await plan(was, number, [{ ...items[0], key: "007", value: { id: "007" } }], { "Task.id": "code" })).lines).toContain(old);
    expect((await plan(was, keyed("size", { id: { type: "text" }, size: { type: "text" } }), items)).lines).toEqual([old.replace("code", "size")]);
  });

  describe("a removed type", () => {
    const bill = only({ vat: { type: "text" }, token: { type: "text", encrypted: true }, scan: { type: "file" } });
    const note = only({ for: { type: "ref", to: "Bill" } });
    const bills = (key: string, value: object = {}, more: object = {}) => item(key, value, {}, { type: "Bill", ...more });

    it("its items go, with their files, and those no one has", async () => {
      const made = await plan(types({ Bill: bill, Tag: only({}) }), types({ Tag: only({}) }), [bills("a"), bills("b")], {}, [file(F1, "scan", "a", "Bill"), file(F2, "scan", null, "Bill")]);
      expect(made).toMatchObject({ ask: [], lines: ["type Bill removed: 2 items deleted permanently, with 1 file"], deletes: true, deletedTypes: ["Bill"], items: [], files: [] });
      expect(made.deletedFiles).toEqual([F1, F2]);
    });

    it("moved to one added: keys, stages, dates and files as they are, encrypted values gone; nothing else about it is a removal", async () => {
      const sealed = { $sealed: { at: "x", ciphertext: "y" } };
      const pages = (type: string) => ({ pages: [{ list: type, columns: ["name"] }] });
      const staged = { ...bill, stages: STAGES };
      const before = types({ Bill: staged, Note: note }, pages("Bill"));
      const after = types({ Invoice: staged, Note: only({ for: { type: "ref", to: "Invoice" } }) }, pages("Invoice"));
      const items = [
        bills("a", { vat: "1", token: sealed }, { stage: "doing", stageDates: { doing: NOW } }),
        bills("b", { scan: ref(F1) }),
        item("n", { for: "a" }, {}, { type: "Note" }),
      ];
      const files = [file(F1, "scan", "b", "Bill")];
      const asked = await plan(before, after, items, {}, files);
      expect(asked.ask).toEqual([{ id: "type Bill", line: "type Bill removed: 2 items", them: "them", to: [{ value: "Invoice", label: "Invoice" }], canDelete: true }]);
      expect(asked.lines).toContain("type Bill removed: 2 items; Save asks whether to move them to Invoice, or delete them");

      const made = await plan(before, after, items, { "type Bill": "Invoice" }, files);
      expect(made).toMatchObject({
        ask: [],
        lines: ["type Bill → Invoice: 2 items moved", "Invoice.token: encrypted values of 1 item deleted permanently, as they can't be moved"],
        deletedTypes: [],
        files: [{ id: F1, type: "Invoice", field: "scan" }],
      });
      expect(made.items).toEqual([
        { ...items[0], type: "Invoice", value: { name: "a", vat: "1" } },
        { ...items[1], type: "Invoice" },
      ]);
      expect(Object.keys(made.before.types)).toEqual(["Invoice", "Note"]);
      expect((await plan(before, after, items, { "type Bill": null }, files)).deletedTypes).toEqual(["Bill"]);
    });

    it("chosen first: then its fields and stages, as the new type's", async () => {
      const before = types({ Bill: only({ vat: { type: "text" } }, { stages: STAGES }) });
      const after = types({ Invoice: only({ tax: { type: "text" } }, { stages: stagesOf(["new", "done"]) }) });
      const items = [bills("a", { vat: "1" }, { stage: "doing" })];
      expect((await plan(before, after, items, { "Bill.vat": "tax" })).ask.map((a) => a.id)).toEqual(["type Bill"]);
      expect((await plan(before, after, items, { "type Bill": "Invoice" })).ask.map((a) => a.id)).toEqual(["Invoice.vat", "Invoice stage doing"]);
      const made = await plan(before, after, items, { "type Bill": "Invoice", "Invoice.vat": "tax", "Invoice stage doing": "done" });
      expect(made.lines).toEqual(["type Bill → Invoice: 1 item moved", "Invoice.vat → Invoice.tax: values of 1 item moved", "Invoice stage doing removed: 1 item moved to done"]);
      expect(made.items).toEqual([{ ...items[0], type: "Invoice", value: { name: "a", tax: "1" }, stage: "done", stageDates: { done: NOW } }]);
    });

    it("only to a type without items, one type each; nothing to ask when it has none, or none was added", async () => {
      const tag = only({});
      const before = types({ A: tag, B: tag });
      const after = types({ C: tag, D: tag });
      const items = [item("a", {}, {}, { type: "A" }), item("b", {}, {}, { type: "B" })];
      expect((await plan(before, after, [...items, item("old", {}, {}, { type: "C" })])).ask.map((a) => a.to.map((t) => t.value))).toEqual([["D"], ["D"]]);
      expect((await plan(before, after, items, { "type A": "C", "type B": "C" })).ask.map((a) => a.id)).toEqual(["type B"]);
      expect((await plan(before, after)).lines).toEqual(["type A removed", "type B removed"]);
    });
  });

  describe("a removed stage", () => {
    const of = (stages: object) => types({ Task: only({}, { stages }) });
    const at = (key: string, stage: string | null, stageDates: Record<string, string> = {}) => item(key, {}, {}, { stage, stageDates });
    const [d1, d2, d3] = ["2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z", "2026-11-03T00:00:00.000Z"];

    it("its items are always moved where the user chooses, those with no stage too when it was the first", async () => {
      const items = [at("a", "new"), at("b", null), at("c", "done")];
      const made = await plan(of(STAGES), of(stagesOf(["doing", "done"])), items);
      expect(made.ask).toEqual([
        {
          id: "Task stage new",
          line: "Task stage new removed: 2 items are in it",
          them: "them",
          to: [
            { value: "doing", label: "doing" },
            { value: "done", label: "done" },
          ],
          canDelete: false,
        },
      ]);
      expect(made.lines).toEqual(["Task stage new removed: 2 items are in it; Save asks which stage they move to"]);
      for (const choice of [null, "new", "nope"]) expect((await plan(of(STAGES), of(stagesOf(["doing", "done"])), items, { "Task stage new": choice })).ask).toHaveLength(1);
      const moved = await plan(of(STAGES), of(stagesOf(["doing", "done"])), items, { "Task stage new": "doing" });
      expect(moved.items.map((i) => [i.key, i.stage, i.stageDates])).toEqual([
        ["a", "doing", { doing: NOW }],
        ["b", "doing", { doing: NOW }],
      ]);
      expect(moved.deletes).toBe(false);
      // Not the first: an item with no stage isn't in it.
      expect((await plan(of(STAGES), of(stagesOf(["new", "done"])), [at("b", null)])).ask).toEqual([]);
    });

    it("to a new one, a rename: the dates go too, of items past it as well, the earliest kept", async () => {
      const items = [at("a", "doing", { new: d1, doing: d2 }), at("b", "done", { doing: d1, done: d3 })];
      const made = await plan(of(STAGES), of(stagesOf(["new", "active", "done"])), items, { "Task stage doing": "active" });
      expect(made).toMatchObject({ deletes: false, lines: ["Task stage doing removed: 1 item moved to active; the date 2 items reached it moved to active"] });
      expect(made.items.map((i) => [i.stage, i.stageDates])).toEqual([
        ["active", { new: d1, active: d2 }],
        ["done", { active: d1, done: d3 }],
      ]);
      const both = await plan(of(STAGES), of(stagesOf(["open", "done"])), [at("a", "doing", { new: d1, doing: d2 }), at("b", "doing", { new: d3, doing: d2 })], {
        "Task stage new": "open",
        "Task stage doing": "open",
      });
      expect(both.items.map((i) => [i.stage, i.stageDates])).toEqual([
        ["open", { open: d1 }],
        ["open", { open: d2 }],
      ]);
    });

    it("to one that was there: only its items, dated now unless they reached it before; its dates go", async () => {
      const items = [at("a", "doing", { doing: d2 }), at("b", "doing", { doing: d2, done: d1 }), at("c", "new", { doing: d1 })];
      const made = await plan(of(STAGES), of(stagesOf(["new", "done"])), items, { "Task stage doing": "done" });
      expect(made).toMatchObject({ deletes: true, lines: ["Task stage doing removed: 2 items moved to done; the date 3 items reached it deleted permanently"] });
      expect(made.items.map((i) => [i.stage, i.stageDates])).toEqual([
        ["done", { done: NOW }],
        ["done", { done: d1 }],
        ["new", {}],
      ]);
    });

    it("with no items in it, only its dates: asked about when there is a new one to move them to", async () => {
      const items = [at("a", "done", { doing: d1, done: d2 })];
      expect((await plan(of(STAGES), of(stagesOf(["new", "done"])), items))).toMatchObject({
        ask: [],
        lines: ["Task stage doing removed: the date 1 item reached it deleted permanently"],
        items: [{ stage: "done", stageDates: { done: d2 } }],
      });
      const renamed = of(stagesOf(["new", "active", "done"]));
      expect((await plan(of(STAGES), renamed, items)).ask).toEqual([
        expect.objectContaining({ line: "Task stage doing removed: 1 item has the date it was reached", to: [{ value: "active", label: "active" }], canDelete: true }),
      ]);
      expect((await plan(of(STAGES), renamed, items, { "Task stage doing": "active" })).items[0].stageDates).toEqual({ active: d1, done: d2 });
      expect((await plan(of(STAGES), renamed, items, { "Task stage doing": null })).items[0].stageDates).toEqual({ done: d2 });
    });

    it("all of them: the stages and their dates go, the items stay", async () => {
      const made = await plan(of(STAGES), types({ Task: only({}) }), [at("a", "doing", { doing: d1 }), at("b", null)]);
      expect(made).toMatchObject({
        deletes: true,
        deletedTypes: [],
        lines: ["Task stages removed (new, doing, done): the stage and stage dates of 1 item deleted permanently"],
        items: [{ key: "a", value: { name: "a" }, stage: null, stageDates: {} }],
      });
    });
  });

  it("a field that becomes mine: what only a pipeline wrote becomes the user's, and nothing is asked", async () => {
    const before = types({ Task: only({ "shop.name": { type: "text" } }) });
    const mine = { "shop.name": { type: "text", mine: true } };
    const items = [item("a", { shop: { name: "Northwind" } }), item("b", { shop: { name: "Northwind" } }, { "shop.name": "Contoso" })];
    const made = await plan(before, types({ Task: only(mine) }), items);
    expect(made).toMatchObject({ ask: [], lines: [], deletes: false });
    expect(made.items).toEqual([{ ...items[0], value: { name: "a" }, mine: { "shop.name": "Northwind" } }]);
    // A type pipelines don't write: nothing to keep from them.
    expect((await plan(before, types({ Task: only(mine, { mine: true }) }), items)).items).toEqual([]);
  });

  it("a kind changed deletes nothing: only those that fitted before are said", async () => {
    const level = (values: string[]) => task({ fields: { ...FIELDS, level: { type: "enum", values } } });
    expect((await plan(task(), level(["low"]), [item("a", { level: "high" }), item("b", { level: "low" })]))).toMatchObject({
      lines: ["Task.level: enum (low, high) → enum (low): 1 item has a value that no longer fits"],
      deletes: false,
      items: [],
    });
    // Over what the pipeline wrote ("big"), the user typed 12: that is its value.
    const number = task({ fields: { ...FIELDS, size: { type: "number" } } });
    expect((await plan(task(), number, [item("a", { size: "big" }, { size: "12" })])).lines).toEqual([]);
    expect((await plan(number, task({ fields: { ...FIELDS, size: { type: "date" } } }), [item("a", { size: "big" })])).lines).toEqual([]);
    // One value is read as a list of text (M65).
    expect((await plan(task(), task({ fields: { ...FIELDS, size: { type: "list", of: "text" } } }), [item("a", { size: "big" })])).lines).toEqual([]);
  });

  it("a ref to another type: its values point at the old one", async () => {
    const of = (to: string) => types({ Task: only({ for: { type: "ref", to } }), Tag: only({}), Area: only({}) });
    expect((await plan(of("Tag"), of("Area"), [item("a", { for: "home" }), item("b")]))).toMatchObject({
      lines: ["Task.for: to changed: 1 item points at Tag, not Area"],
      items: [],
    });
  });
});
