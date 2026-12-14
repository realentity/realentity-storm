import { DataTypeSchema } from "./app";
import { mapItem, mapItems, mappingsOf, mapPathTo, mapToIssues, parseMapPath, valueAtPath, whyNotMapped } from "./map-to";

const bill = DataTypeSchema.parse({
  key: "bill_key",
  fields: {
    bill_key: { type: "text", required: true },
    issuer: { type: "text", required: true },
    amount: { type: "money", currency: "currency" },
    currency: { type: "text" },
    due_date: { type: "date" },
    paid: { type: "yesno" },
    tags: { type: "list", of: "text" },
    "company.name": { type: "text" },
  },
});

const fields = {
  bill_key: "id",
  issuer: "issuer.legalName",
  amount: "total.amount",
  currency: "total.currency",
  due_date: "dueDate",
  paid: "flags.paid",
  tags: "labels[].name",
  "company.name": "lines[0].vendor",
};

const answer = {
  id: 7,
  issuer: { legalName: "Power Co" },
  total: { amount: "1 250.40", currency: "BGN" },
  dueDate: "2026-12-20",
  flags: { paid: "no" },
  labels: [{ name: "home" }, { name: "power" }, { other: 1 }],
  lines: [{ vendor: "Grid" }, { vendor: "Other" }],
};

// M75-T1: a mapper's paths and its items
describe("a mapper (M75-T1)", () => {
  it("reads a path: keys with dots, an element by index, every element", () => {
    expect(parseMapPath("issuer.legalName")).toEqual([{ key: "issuer" }, { key: "legalName" }]);
    expect(parseMapPath("lines[0].vendor")).toEqual([{ key: "lines", index: 0 }, { key: "vendor" }]);
    expect(parseMapPath("labels[].name")).toEqual([{ key: "labels", index: "each" }, { key: "name" }]);
    expect(parseMapPath("@id")).toEqual([{ key: "@id" }]);
    expect(valueAtPath(answer, [{ key: "labels", index: "each" }, { key: "name" }])).toEqual(["home", "power"]);
    expect(valueAtPath(answer, [{ key: "lines", index: 1 }, { key: "vendor" }])).toBe("Other");
    expect(valueAtPath(answer, [{ key: "lines", index: 5 }, { key: "vendor" }])).toBeUndefined();
    expect(valueAtPath(answer, [{ key: "issuer" }, { key: "name" }])).toBeUndefined();
    expect(valueAtPath(answer, [{ key: "tags", index: "each" }])).toBeUndefined();
    expect(valueAtPath({ tags: ["a", "b"] }, [{ key: "tags", index: "each" }])).toEqual(["a", "b"]);
    // Only the item's own keys: nothing it inherits, and an index only into a list.
    expect(valueAtPath({}, [{ key: "constructor" }])).toBeUndefined();
    expect(valueAtPath({ lines: { vendor: "Grid" } }, [{ key: "lines", index: 0 }, { key: "vendor" }])).toBeUndefined();
  });

  it("says why a path isn't one", () => {
    expect(parseMapPath("")).toMatch(/is empty/);
    expect(parseMapPath("a..b")).toMatch(/isn't a path/);
    expect(parseMapPath("a[x]")).toMatch(/isn't a path/);
    expect(parseMapPath("a[].b[]")).toMatch(/once only/);
  });

  it("maps an item onto the type, each value as its kind, nested names nested", () => {
    expect(mapItem(bill, fields, answer)).toEqual({
      ok: true,
      value: {
        bill_key: "7",
        issuer: "Power Co",
        amount: 1250.4,
        currency: "BGN",
        due_date: "2026-12-20",
        paid: false,
        tags: ["home", "power"],
        company: { name: "Grid" },
      },
    });
  });

  it("leaves a field out that isn't there, or is null or empty: a save keeps what it had", () => {
    const one = mapItem(bill, fields, { id: "b1", issuer: { legalName: "Water" }, dueDate: null, total: { amount: "" } });
    expect(one).toEqual({ ok: true, value: { bill_key: "b1", issuer: "Water" } });
  });

  it("leaves an item out with why: a value not its kind, the key or a required field missing", () => {
    expect(mapItem(bill, fields, { ...answer, dueDate: "soon" })).toEqual({ ok: false, key: "7", problems: ["due_date (dueDate) isn't a date (2026-11-03)"] });
    expect(mapItem(bill, fields, { ...answer, id: undefined })).toEqual({ ok: false, key: null, problems: ["bill_key (id) is missing"] });
    expect(mapItem(bill, fields, { ...answer, issuer: {} })).toEqual({ ok: false, key: "7", problems: ["issuer (issuer.legalName) is missing"] });
    expect(mapItem(bill, fields, "text")).toEqual({ ok: false, key: null, problems: ["isn't an object"] });
  });

  it("maps a list of items, saying which were left out, and which needed paths none has", () => {
    const mapped = mapItems(bill, fields, [answer, { id: "b2", issuer: { legalName: "Gas" }, dueDate: "never" }, 3]);
    expect(mapped.items.map((i) => i.bill_key)).toEqual(["7"]);
    expect(mapped.invalid).toEqual([
      { index: 1, key: "b2", problems: ["due_date (dueDate) isn't a date (2026-11-03)"] },
      { index: 2, key: null, problems: ["isn't an object"] },
    ]);
    expect(mapped.absent).toEqual([]);
    // The answer changed: no item has the key's path, nor the issuer's.
    expect(mapItems(bill, fields, [{ uid: 1, vendor: "x" }, { uid: 2 }]).absent).toEqual(["bill_key (id)", "issuer (issuer.legalName)"]);
    // An optional field no item has is no sign of it.
    expect(mapItems(bill, fields, [{ id: 1, issuer: { legalName: "x" } }]).absent).toEqual([]);
    expect(mapItems(bill, fields, []).absent).toEqual([]);
  });

  it("checks a mapping before any item: the fields, the paths, the key", () => {
    expect(mapToIssues(bill, "bill", fields)).toEqual([]);
    expect(mapToIssues(bill, "bill", { issuer: "x", nope: "y", tags: "a[" })).toEqual([
      { field: "nope", message: 'bill has no field "nope" (fields: bill_key, issuer, amount, currency, due_date, paid, tags, company.name)' },
      { field: "tags", message: "\"a[\" isn't a path: keys with dots, an element by index (lines[0]) or every one (labels[])" },
      { field: "bill_key", message: "the key, bill_key, is mapped: it tells bill's data items apart" },
    ]);
    expect(mapToIssues(bill, "bill", { ...fields, issuer: 3 })).toEqual([{ field: "issuer", message: "is a path, as text (issuer.legalName)" }]);
    const auto = DataTypeSchema.parse({ key: "id", fields: { id: { type: "text", auto: true }, title: { type: "text" } } });
    expect(mapToIssues(auto, "task", { title: "name" })).toEqual([]);
  });
});

// M75-T2: the mapper's page: a value clicked in the sample is its path; a field it can't map says why
describe("the mapper's page (M75-T2)", () => {
  it("writes a value's place in an item as a path", () => {
    expect(mapPathTo(["issuer", "legalName"], false)).toBe("issuer.legalName");
    expect(mapPathTo(["lines", 0, "amount"], false)).toBe("lines[0].amount");
    expect(mapPathTo(["lines", 12], false)).toBe("lines[12]");
    // For a list field: every element of the first list on the way.
    expect(mapPathTo(["labels", 1, "name"], true)).toBe("labels[].name");
    expect(mapPathTo(["a", 0, "b", 2, "c"], true)).toBe("a[].b[2].c");
    // A list itself, for a list field.
    expect(mapPathTo(["tags"], true)).toBe("tags");
    // Each path written reads back as the same place.
    for (const [place, each] of [[["lines", 3, "amount"], false], [["labels", 0, "name"], true]] as const) {
      const path = mapPathTo(place, each)!;
      expect(typeof parseMapPath(path)).not.toBe("string");
    }
    // No path says it.
    expect(mapPathTo([], false)).toBeNull();
    expect(mapPathTo([0, "name"], false)).toBeNull();
    expect(mapPathTo(["grid", 0, 1], false)).toBeNull();
    expect(mapPathTo(["a.b"], false)).toBeNull();
    expect(mapPathTo(["a[0]"], false)).toBeNull();
    expect(mapPathTo([""], false)).toBeNull();
    expect(mapPathTo(["lines", 10000], false)).toBeNull();
    expect(mapPathTo(["lines", 9999], false)).toBe("lines[9999]");
  });

  it("says why a field isn't mapped", () => {
    const paper = DataTypeSchema.parse({
      key: "id",
      fields: {
        id: { type: "text", required: true },
        note: { type: "text", mine: true },
        scan: { type: "file" },
        photo: { type: "image" },
        title: { type: "text" },
      },
      stages: { field: "state", states: ["new", "done"], initial: "new", moves: [{ from: "new", to: ["done"] }] },
    });
    expect(Object.fromEntries(Object.keys(paper.fields).map((f) => [f, whyNotMapped(paper, f)]))).toEqual({
      id: null,
      note: "is mine: a pipeline can't write it",
      state: "is its stage: data.save's stage: moves it",
      scan: "is a file: file.keep keeps one",
      photo: "is a image: file.keep keeps one",
      title: null,
    });
    // A credential is on a type of mine only (refused whole), and said all the same.
    const login = { ...paper, fields: { ...paper.fields, login: { type: "credential" as const, for: "api.example.com", required: false, mine: false } } };
    expect(whyNotMapped(login, "login")).toBe("is a credential: only the user sets it");
  });
});

describe("a proposal's mappers (M75-T5)", () => {
  it("lists each data.mapTo of a pipeline, field by field, in its order; nothing of the other steps", () => {
    const steps = [
      { id: "fetch", type: "http.fetch", with: { url: "https://api.example.com/bills", fields: { a: "b" } } },
      { id: "bills", type: "data.mapTo", with: { items: "{{fetch.items}}", type: "bill", fields: { bill_key: "id", issuer: "issuer.legalName", amount: 3 } } },
      { id: "save", type: "data.save", with: { items: "{{bills.items}}", type: "bill" } },
      { id: "loose", type: "data.mapTo", with: { items: "{{fetch.items}}", fields: ["id"] } },
      { id: "bare", type: "data.mapTo" },
    ];
    expect(mappingsOf({ steps })).toEqual([
      { step: "bills", type: "bill", fields: [{ field: "bill_key", path: "id" }, { field: "issuer", path: "issuer.legalName" }] },
      { step: "loose", type: "", fields: [] },
      { step: "bare", type: "", fields: [] },
    ]);
    expect(mappingsOf({ steps: [] })).toEqual([]);
    // With the App's types: in its type's order (a field it doesn't have, last), as its mapper lists them.
    const bill = DataTypeSchema.parse({ key: "bill_key", fields: { bill_key: { type: "text" }, amount: { type: "number" }, issuer: { type: "text" } } });
    const written = [{ id: "m", type: "data.mapTo", with: { type: "bill", fields: { gone: "x", issuer: "issuer.legalName", amount: "total", bill_key: "id" } } }];
    expect(mappingsOf({ steps: written }, { bill })[0].fields.map((f) => f.field)).toEqual(["bill_key", "amount", "issuer", "gone"]);
    expect(mappingsOf({ steps: written }, { other: bill })[0].fields.map((f) => f.field)).toEqual(["gone", "issuer", "amount", "bill_key"]);
  });
});
