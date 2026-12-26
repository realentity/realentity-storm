import { checkEntity, keyOf, nextValue, type DataType } from "./app";

const type: DataType = {
  key: "id",
  fields: {
    id: { type: "text", required: true, mine: false },
    title: { type: "text", required: true, mine: false },
    notes: { type: "longtext", required: false, mine: false },
    tags: { type: "list", of: "text", required: false, mine: false },
    due: { type: "date", required: false, mine: false },
    amount: { type: "number", required: false, mine: false },
    "address.city": { type: "text", required: false, mine: false },
    kind: { type: "enum", values: ["bug", "idea"], required: false, mine: false },
    steps: { type: "longtext", required: true, mine: false, when: { kind: "bug" } },
    rating: { type: "number", required: false, mine: true },
  },
} as unknown as DataType;

const stored = { id: "c1", title: "Login fails", notes: "Since Monday", tags: ["auth"], due: "2026-12-10", amount: 3, address: { city: "Sofia" }, extra: "a" };

// M72-T7e: one rule for every kind of value
describe("nextValue", () => {
  it("keeps what the item doesn't give, nested fields too; what the type doesn't name is the item's", () => {
    expect(nextValue(type, { id: "c1", other: "b" }, stored)).toEqual({
      value: { id: "c1", title: "Login fails", notes: "Since Monday", tags: ["auth"], due: "2026-12-10", amount: 3, address: { city: "Sofia" }, other: "b" },
      key: "c1",
      problems: [],
      rejected: false,
      sent: ["id"],
    });
  });

  it("null clears any field that isn't required; \"\" only text, a list of text too", () => {
    const cleared = nextValue(type, { id: "c1", notes: null, due: null, amount: null, address: { city: null } }, stored);
    expect(cleared.value).toEqual({ id: "c1", title: "Login fails", tags: ["auth"], address: {} });
    const empty = nextValue(type, { id: "c1", notes: "", tags: "", due: "", amount: "", kind: "" }, stored);
    expect(empty.value).toMatchObject({ due: "2026-12-10", amount: 3 });
    expect(empty.value).not.toHaveProperty("notes");
    expect(empty.value).not.toHaveProperty("tags");
    expect(empty.problems).toEqual([]);
    expect(empty.sent).toEqual(["id"]);
  });

  it("a value of another kind is said, and the one there stays", () => {
    const wrong = nextValue(type, { id: "c1", due: "soon", amount: "a lot", kind: "question" }, stored);
    expect(wrong.value).toMatchObject({ due: "2026-12-10", amount: 3 });
    expect(wrong.value).not.toHaveProperty("kind");
    expect(wrong.problems).toEqual(["due isn't a date (2026-11-03)", "amount isn't a number", "kind isn't one of bug, idea"]);
    expect(wrong.rejected).toBe(false);
  });

  it("gives what it took: those to attach or seal", () => {
    expect(nextValue(type, { id: "c1", title: "Logout fails", amount: "4", due: "soon" }, stored).sent).toEqual(["id", "title", "amount"]);
  });

  it("never clears a required field; without one, or with one of another kind, it isn't saved, said once", () => {
    expect(nextValue(type, { id: "c1", title: null }, stored).value).toMatchObject({ title: "Login fails" });
    expect(nextValue(type, { id: "c1", title: "" }, stored).value).toMatchObject({ title: "Login fails" });
    expect(nextValue(type, { id: "c2", title: null }, null)).toMatchObject({ key: null, rejected: true, problems: ["title is missing"] });
    expect(nextValue(type, { id: "c2", title: ["a", { b: 1 }] }, null)).toMatchObject({ rejected: true, problems: ["title isn't text"] });
  });

  it("is required as the entity will be: by its other fields (when), and what the user set counts", () => {
    expect(nextValue(type, { id: "c1", kind: "bug" }, stored)).toMatchObject({ rejected: true, problems: ["steps is missing"] });
    expect(nextValue(type, { id: "c1", kind: "idea" }, stored).rejected).toBe(false);
    const { title: _, ...untitled } = stored;
    expect(nextValue(type, { id: "c1" }, untitled, { title: "Typed by me" })).toMatchObject({ rejected: false, value: { id: "c1" } });
    expect(nextValue(type, { id: "c1" }, untitled).rejected).toBe(true);
  });

  it("never takes a field of mine, nor keeps one", () => {
    const result = nextValue(type, { id: "c1", rating: 5 }, { ...stored, rating: 4 });
    expect(result.value).not.toHaveProperty("rating");
    expect(result.problems).toEqual(["rating is mine: a pipeline can't set it"]);
  });

  it("is checkEntity for a new entity, which says nothing of what it sent", () => {
    const item = { id: "c3", title: "New", due: "soon", extra: 1 };
    const { sent: _, ...checked } = nextValue(type, item, null);
    expect(checkEntity(type, item)).toEqual(checked);
  });
});

describe("keyOf", () => {
  it("is the key as the type reads it; none when it is missing or of another kind", () => {
    const numbered = { ...type, fields: { ...type.fields, id: { type: "number", required: true, mine: false } } } as DataType;
    expect(keyOf(type, { id: " c1 " })).toBe("c1");
    expect(keyOf(numbered, { id: "42" })).toBe("42");
    expect(keyOf(numbered, { id: "x" })).toBeNull();
    expect(keyOf(type, { id: "" })).toBeNull();
    expect(keyOf(type, {})).toBeNull();
  });
});
