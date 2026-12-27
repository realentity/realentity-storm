import { AppDefinitionSchema, EntityFieldSchema } from "@realentity/storm-shared";
import { dataIssues, type StoredItem } from "./app-data";

const STAGES = { field: "status", initial: "new", states: ["new", "doing", "done"], moves: [{ from: "new", to: ["doing"] }] };
const stages = (states: string[], initial = states[0]) => ({ ...STAGES, initial, states, moves: [{ from: states[0], to: [states[1]] }] });
const UUID = "00000000-0000-4000-8000-000000000001";
const SEALED = {
  $sealed: { at: "a/task/one/token", ciphertext: "", iv: "", authTag: "", wrappedDek: "", keyVersion: 1, hash: "h", hashKeyVersion: 1 },
};

type Fields = Record<string, object>;
const app = (types: Record<string, object>, more: object = {}) => AppDefinitionSchema.parse({ title: "Tasks", types, ...more });
/** A type of these fields, besides its key. */
const type = (fields: Fields = {}, more: object = {}) => ({ key: "name", fields: { name: { type: "text" }, ...fields }, ...more });
const task = (fields: Fields = {}, more: object = {}) => app({ task: type(fields, more), other: type() });

const item = (value: object = {}, mine: object = {}, more: Partial<StoredItem> = {}): StoredItem => ({
  type: "task",
  key: "one",
  value: { name: "one", ...value },
  mine: { ...mine },
  stage: null,
  stageDates: {},
  ...more,
});

/** The issues as lines, the same however many items are read at a time, with none of them changed. */
const issues = async (before: ReturnType<typeof app>, after: ReturnType<typeof app>, items: StoredItem[]) => {
  const given = structuredClone(items);
  const read: string[] = [];
  const by = (size: number) =>
    dataIssues(before, after, async function* (name) {
      read.push(name);
      const of = items.filter((i) => i.type === name);
      for (let from = 0; from < of.length; from += size) yield await Promise.resolve(of.slice(from, from + size));
    });
  const found = await by(500);
  expect(await by(1)).toEqual(found);
  expect(items).toEqual(given);
  return { lines: found.map(({ path, message }) => `${path} ${message}`), read: [...new Set(read)] };
};
const lines = async (...args: Parameters<typeof issues>) => (await issues(...args)).lines;

// M72-T7e: a save never changes data: what the saved data doesn't allow
describe("what the saved data doesn't allow of a version of an App", () => {
  it("nothing without data, whatever changes; items with no value in what changes are no data of it", async () => {
    const before = task({ size: { type: "text" }, level: { type: "enum", values: ["low", "high"] } }, { stages: STAGES });
    const after = app({ job: type({ size: { type: "number" } }, { mine: true }) });
    expect(await lines(before, after, [])).toEqual([]);
    const changed = task({ level: { type: "number", mine: true } });
    const empty = [item({ size: "" }, { size: null }), item({ size: null, level: [] }, {}, { key: "two" }), item({}, { size: "" }, { key: "three" })];
    expect(await lines(before, changed, empty)).toEqual([]);
  });

  it("reads only the types a change may be refused for", async () => {
    const before = task({ size: { type: "text" } });
    const free = task({ size: { type: "text", label: "How big" } }, { description: "Things to do", title: "size" });
    expect(await issues(before, free, [item({ size: "L" })])).toEqual({ lines: [], read: [] });
    expect(await issues(before, task(), [item({ size: "L" })])).toEqual({ lines: ["task.size can't be removed: 1 item has a value"], read: ["task"] });
  });

  describe("a field", () => {
    it("removed: by what a pipeline wrote or the user set, each item once, also one no longer in its source", async () => {
      const before = task({ size: { type: "text" }, "box.depth": { type: "number" } });
      const items = [
        item({ size: "L", box: { depth: 0 } }, { size: "M" }),
        item({}, { size: "S" }, { key: "two" }),
        item({ box: { other: 1 } }, {}, { key: "three" }),
        item({ size: "L" }, {}, { key: "one", type: "other" }),
      ];
      expect(await lines(before, task(), items)).toEqual(["task.size can't be removed: 2 items have a value", "task.box.depth can't be removed: 1 item has a value"]);
    });

    it("renamed: the old one can't be removed", async () => {
      expect(await lines(task({ size: { type: "text" } }), task({ width: { type: "text" } }), [item({ size: "L" })])).toEqual([
        "task.size can't be removed: 1 item has a value",
      ]);
    });

    it("false and no are values", async () => {
      const before = task({ paid: { type: "yesno" }, count: { type: "number" } });
      expect(await lines(before, task(), [item({ paid: false, count: 0 })])).toHaveLength(2);
    });

    it("what doesn't say what its values mean changes freely, an enum's new values too", async () => {
      const before = app({
        task: type({
          project: { type: "ref", to: "other" },
          part: { type: "ref", to: "other" },
          kind: { type: "enum", values: ["a", "b"] },
          tags: { type: "list", of: "text" },
          note: { type: "text" },
        }),
        other: type({ project: { type: "ref", to: "other" } }),
      });
      const after = app({
        task: type({
          note: { type: "text", label: "Notes", help: "Anything", required: true, when: { kind: "b" }, control: { select: { from: "other" } } },
          project: { type: "ref", to: "other" },
          part: { type: "ref", to: "other", match: "project" },
          // M76: a control is how it is shown and entered, not what it means.
          kind: { type: "enum", values: ["c", "b", "a"], control: "buttons" },
          tags: { type: "list", of: "text", unique: false, caseSensitive: true, control: "chips" },
        }),
        other: type({ project: { type: "ref", to: "other" } }),
      });
      expect(await lines(before, after, [item({ project: "x", part: "y", kind: "a", tags: ["t"], note: "n" })])).toEqual([]);
    });

    it.each([
      ["its kind, even to one that takes the value", { type: "text" }, { type: "longtext" }, "L"],
      ["what a list is of", { type: "list" }, { type: "list", of: "text" }, ["a"]],
      ["what it points at", { type: "ref", to: "task" }, { type: "ref", to: "other" }, "one"],
      ["becomes mine", { type: "text" }, { type: "text", mine: true }, "L"],
      ["is mine no more", { type: "text", mine: true }, { type: "text" }, "L"],
      ["becomes encrypted", { type: "text" }, { type: "text", encrypted: true }, "L"],
      ["is encrypted no more", { type: "text", encrypted: true }, { type: "text" }, SEALED],
      ["its currency", { type: "money" }, { type: "money", currency: "name" }, 10],
      ["an enum's value gone, used or not", { type: "enum", values: ["a", "b"] }, { type: "enum", values: ["a"] }, "a"],
      // M76: a list of text limited to its values, or no longer.
      ["a list of text given values", { type: "list", of: "text" }, { type: "list", of: "text", values: ["a"] }, ["a"]],
      ["a list of text's values gone", { type: "list", of: "text", values: ["a"] }, { type: "list", of: "text" }, ["a"]],
    ])("with data can't change: %s", async (_, was, now, value) => {
      expect(await lines(task({ size: was }), task({ size: now }), [item({ size: value })])).toEqual([
        "task.size can't change like this: 1 item has a value. Add a new field instead",
      ]);
      expect(await lines(task({ size: was }), task({ size: now }), [item()])).toEqual([]);
    });

    it("with data can't change: the host a credential is for", async () => {
      const [was, now] = ["api.example.com", "mail.example.com"].map((host) => task({ login: { type: "credential", for: host } }, { mine: true }));
      expect(await lines(was, now, [item({}, { login: UUID })])).toEqual(["task.login can't change like this: 1 item has a value. Add a new field instead"]);
    });

    // An option added to fields later is refused with data, until it is said to be free: it has to be in one list.
    it("every option of a field is either known to change freely or refused", () => {
      const free = ["label", "help", "required", "when", "match", "unique", "caseSensitive", "control"];
      const refused = ["type", "mine", "currency", "to", "of", "for", "auto", "encrypted"];
      expect(Object.keys(EntityFieldSchema.shape).sort()).toEqual([...free, ...refused, "values"].sort());
    });

    it("an option that is written as it is by default is no change", async () => {
      const [was, now] = [task({ size: { type: "text" } }), task({ size: { type: "text", encrypted: false, mine: false } })];
      expect(await lines(was, now, [item({ size: "L" })])).toEqual([]);
      expect(await lines(now, was, [item({ size: "L" })])).toEqual([]);
    });

    it("added under a name items already have: only when all of it fits", async () => {
      const add = (field: object, ...items: StoredItem[]) => lines(task(), task({ size: field }), items);
      const two = [item({ size: "12" }), item({}, { size: "13" }, { key: "two" })];
      expect(await add({ type: "number" }, ...two)).toEqual([]);
      expect(await add({ type: "number" }, ...two, item({ size: "big" }, {}, { key: "three" }))).toEqual([
        "task.size can't be added like this: 1 item has a value saved under this name before",
      ]);
      // One part fits, the other doesn't.
      expect(await add({ type: "number" }, item({ size: 1 }, { size: "big" }))).toHaveLength(1);
      expect(await add({ type: "number" }, item({ size: "" }, { size: null }))).toEqual([]);
    });

    it.each([
      ["of mine", { type: "text", mine: true }, "L", {}],
      ["encrypted", { type: "text", encrypted: true }, "L", {}],
      ["a file", { type: "file" }, { id: UUID }, {}],
      ["an image", { type: "image" }, { id: UUID }, {}],
      ["a credential", { type: "credential", for: "api.example.com" }, UUID, { mine: true }],
      ["text, over a sealed value", { type: "text" }, SEALED, {}],
    ])("never added over what items already have: %s", async (_, field, value, more) => {
      expect(await lines(task({}, more), task({ size: field }, more), [item({ size: value })])).toEqual([
        "task.size can't be added like this: 1 item has a value saved under this name before",
      ]);
      expect(await lines(task({}, more), task({ size: field }, more), [item()])).toEqual([]);
    });
  });

  describe("a type", () => {
    it("with items can't be removed or renamed, nor its key or who writes it changed", async () => {
      const before = task({ code: { type: "text" } });
      expect(await lines(before, app({ other: type() }), [item(), item({}, {}, { key: "two" })])).toEqual(["task can't be removed: it has 2 items"]);
      expect(await lines(before, app({ job: type(), other: type() }), [item()])).toEqual(["task can't be removed: it has 1 item"]);
      expect(await lines(before, task({ code: { type: "text" } }, { key: "code" }), [item()])).toEqual(["task key can't change from name to code: task has 1 item"]);
      expect(await lines(before, task({ code: { type: "text" } }, { mine: true }), [item()])).toEqual(["task mine can't change: task has 1 item"]);
    });

    it("added under a name with items: only when all of them are as its own", async () => {
      const job = (value: object, more: Partial<StoredItem> = {}) => item(value, {}, { type: "job", ...more });
      const added = (...items: StoredItem[]) => lines(task(), app({ task: type(), other: type(), job: type({ pay: { type: "number" } }, { stages: STAGES }) }), items);
      expect(await added(job({ pay: 10 }), job({ name: "two", extra: "kept" }, { key: "two", stage: "doing" }))).toEqual([]);
      const unfit = [
        job({ pay: "a lot" }),
        job({ name: "another" }, { key: "two" }),
        job({ name: undefined }, { key: "three" }),
        job({ name: "four" }, { key: "four", stage: "gone" }),
        job({ name: "five", status: "new" }, { key: "five" }),
      ];
      for (const one of unfit) {
        expect(await added(one)).toEqual(["job can't be added like this: 1 item saved under this name before doesn't fit it"]);
      }
      expect(await added(...unfit)).toEqual(["job can't be added like this: 5 items saved under this name before don't fit it"]);
    });
  });

  describe("stages", () => {
    const staged = (more: object) => task({}, { stages: more });
    const at = (stage: string | null, key = "one", stageDates = {}) => item({}, {}, { key, stage, stageDates });
    const DATE = "2026-01-01T00:00:00.000Z";

    it("one with items in it can't be removed; one with only dates can", async () => {
      const after = staged(stages(["new", "done"]));
      expect(await lines(staged(STAGES), after, [at("doing"), at("doing", "two"), at("done", "three", { doing: DATE }), at(null, "four")])).toEqual([
        "task stage doing can't be removed: 2 items are in it",
      ]);
      expect(await lines(staged(STAGES), after, [at("done", "three", { doing: DATE }), at("gone", "five")])).toEqual([]);
    });

    it("the first one can't change while items count as in it, also when it is removed", async () => {
      const issue = ["task stages can't begin with doing instead of new: 1 item has no stage set, so it counts as in the first"];
      expect(await lines(staged(STAGES), staged(stages(["new", "doing", "done"], "doing")), [at(null), at("new", "two")])).toEqual(issue);
      const removed = staged(stages(["doing", "done"]));
      expect(await lines(staged(STAGES), removed, [at(null)])).toEqual(issue);
      expect(await lines(staged(STAGES), removed, [at(null), at("new", "two")])).toEqual(["task stage new can't be removed: 1 item is in it", ...issue]);
      expect(await lines(staged(STAGES), removed, [at("done")])).toEqual([]);
    });

    it("all of them can't be removed while any item has one, or a date", async () => {
      const issue = (items: string) => [`task stages can't be removed: ${items} a stage or stage dates`];
      expect(await lines(staged(STAGES), task(), [at("new"), at(null, "two", { new: DATE }), at(null, "three")])).toEqual(issue("2 items have"));
      expect(await lines(staged(STAGES), task(), [at(null)])).toEqual([]);
    });

    it("more of them, their moves, label and order change freely", async () => {
      const after = staged({ ...STAGES, label: "Where", states: ["done", "later", "new", "doing"], moves: [{ from: "later", to: ["done"] }] });
      expect(await issues(staged(STAGES), after, [at("doing"), at(null, "two")])).toEqual({ lines: [], read: [] });
    });

    it("added: not over stages from before that aren't among them, nor over values of their field's name", async () => {
      expect(await lines(task(), staged(STAGES), [at(null), at("doing", "two")])).toEqual([]);
      expect(await lines(task(), staged(STAGES), [at("gone")])).toEqual(["task stages can't be added like this: 1 item is in a stage from before that isn't one of them"]);
      const named = ['task stages can\'t be in "status": 1 item has a value saved under this name before'];
      expect(await lines(task(), staged(STAGES), [item({ status: "new" })])).toEqual(named);
      expect(await lines(staged({ ...STAGES, field: "state" }), staged(STAGES), [item({ status: "new" })])).toEqual(named);
      expect(await lines(staged({ ...STAGES, field: "state" }), staged(STAGES), [item({}, {}, { stage: "doing" })])).toEqual([]);
      // Its own field until now: said once, as that field's.
      expect(await lines(task({ status: { type: "text" } }), staged(STAGES), [item({ status: "new" })])).toEqual([
        "task.status can't be removed: 1 item has a value",
      ]);
    });
  });

  it("every issue is said, in the order of the types, with its own count", async () => {
    const before = task({ size: { type: "text" }, level: { type: "text" } }, { stages: STAGES });
    const after = app({ task: type({ level: { type: "number" } }, { stages: stages(["new", "doing"]) }) });
    const items = [
      item({ size: "L", level: "1" }, {}, { stage: "done" }),
      item({ level: "2" }, {}, { key: "two" }),
      item({}, {}, { type: "other" }),
    ];
    expect(await lines(before, after, items)).toEqual([
      "task.size can't be removed: 1 item has a value",
      "task.level can't change like this: 2 items have a value. Add a new field instead",
      "task stage done can't be removed: 1 item is in it",
      "other can't be removed: it has 1 item",
    ]);
  });
});
