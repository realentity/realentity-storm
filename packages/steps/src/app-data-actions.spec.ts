import { type DataType } from "@realentity/storm-shared";
import { actionTarget, actOn, copyOn, copyProblem, type ActedItem } from "./app-data-actions";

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
    expect(actionTarget({ kind: "copyField", type: "Bill", from: "city", to: "town" })).toBe("Bill.city → town");
  });
});

const fields = (all: Record<string, Record<string, unknown>>) =>
  ({
    key: "id",
    fields: Object.fromEntries(Object.entries({ id: { type: "text", required: true }, ...all }).map(([n, f]) => [n, Object.assign({ required: false, mine: false }, f)])),
    stages: { field: "status", initial: "new", states: ["new", "done"], moves: [] },
  }) as unknown as DataType;

// M72-T7e: copying a field to another
describe("copyProblem", () => {
  const kinds = fields({
    status: { type: "enum", values: ["new", "done"] },
    city: { type: "text" },
    town: { type: "text" },
    "town.part": { type: "text" },
    secret: { type: "text", encrypted: true },
    sealed: { type: "text", encrypted: true },
    owner: { type: "ref", to: "Person" },
    owners: { type: "list", of: "ref", to: "Person" },
    place: { type: "ref", to: "Place" },
    token: { type: "credential", for: "api.example.com" },
    other: { type: "credential", for: "other.example.com" },
    doc: { type: "file" },
    photo: { type: "image" },
    scan: { type: "image" },
  });
  const problem = (from: string, to: string) => copyProblem(kinds, from, to);

  it("copies between two of the type's fields, neither the key nor the stage, not one inside the other", () => {
    expect(problem("city", "town")).toBeNull();
    expect(problem("city", "nowhere")).toMatch(/nowhere isn't one of its fields: add it/);
    expect(problem("nowhere", "town")).toMatch(/nowhere isn't one of its fields/);
    expect(problem("city", "city")).toMatch(/another field/);
    expect(problem("city", "id")).toMatch(/id is the key/);
    expect(problem("id", "city")).toMatch(/id is the key/);
    expect(problem("status", "city")).toMatch(/status is the stage/);
    expect(problem("town", "town.part")).toMatch(/inside the other/);
    expect(problem("town.part", "town")).toMatch(/inside the other/);
  });

  it("never copies an encrypted field; plain text goes to one", () => {
    expect(problem("secret", "sealed")).toMatch(/secret is encrypted/);
    expect(problem("secret", "city")).toMatch(/secret is encrypted/);
    expect(problem("city", "secret")).toBeNull();
  });

  it("copies a ref, a credential and a file only to their own kind, each way round", () => {
    expect(problem("owner", "owners")).toBeNull();
    expect(problem("owner", "place")).toMatch(/same type/);
    expect(problem("owner", "city")).toMatch(/same type/);
    expect(problem("city", "owner")).toMatch(/same type/);
    expect(problem("token", "other")).toMatch(/same host/);
    expect(problem("city", "token")).toMatch(/same host/);
    expect(problem("token", "city")).toMatch(/same host/);
    expect(problem("photo", "scan")).toBeNull();
    expect(problem("photo", "doc")).toBeNull();
    expect(problem("doc", "photo")).toMatch(/isn't copied to an image/);
    expect(problem("doc", "city")).toMatch(/only to a file or an image/);
    expect(problem("city", "doc")).toMatch(/only to a file or an image/);
  });
});

describe("copyOn", () => {
  const kinds = fields({
    city: { type: "text" },
    town: { type: "text" },
    note: { type: "longtext" },
    size: { type: "number" },
    count: { type: "number" },
    code: { type: "text" },
    at: { type: "datetime" },
    day: { type: "date" },
    tip: { type: "text", mine: true },
    address: { type: "text" },
    "address.city": { type: "text" },
    "home.city": { type: "text" },
    doc: { type: "file" },
    photo: { type: "image" },
  });
  const copy = (from: string, to: string, over: Partial<ActedItem>) => copyOn(kinds, from, to, item(over));

  it("copies what pipelines wrote and what the user set, each to the same place; the source stays as it was", () => {
    const before = item({ value: { id: "a", city: "Sofia" }, mine: { note: "x" } });
    expect(copyOn(kinds, "city", "town", before)).toEqual({
      next: item({ value: { id: "a", city: "Sofia", town: "Sofia" }, mine: { note: "x" } }),
      copies: [{ place: "value", value: "Sofia", file: null }],
    });
    expect(before.value).toEqual({ id: "a", city: "Sofia" });
    expect(copy("city", "town", { value: { id: "a", city: "Sofia" }, mine: { city: "Varna" } })).toEqual({
      next: item({ value: { id: "a", city: "Sofia", town: "Sofia" }, mine: { city: "Varna", town: "Varna" } }),
      copies: [
        { place: "value", value: "Sofia", file: null },
        { place: "mine", value: "Varna", file: null },
      ],
    });
    expect(copy("tip", "town", { mine: { tip: "Ruse" } })).toMatchObject({ next: { value: { id: "a" }, mine: { tip: "Ruse", town: "Ruse" } } });
  });

  it("copies the value shown, the user's over the pipelines', to a target only the user sets", () => {
    expect(copy("city", "tip", { value: { id: "a", city: "Sofia" }, mine: { city: "Varna" } })).toEqual({
      next: item({ value: { id: "a", city: "Sofia" }, mine: { city: "Varna", tip: "Varna" } }),
      copies: [{ place: "mine", value: "Varna", file: null }],
    });
    expect(copy("city", "tip", { value: { id: "a", city: "Sofia" } })).toMatchObject({ next: { mine: { tip: "Sofia" } } });
    // Shown empty: nothing to copy there.
    expect(copy("city", "tip", { value: { id: "a", city: "Sofia" }, mine: { city: null } })).toBeNull();
  });

  it("copies a value the user emptied as it is, so the target shows what the source does, with the pipelines' under it", () => {
    expect(copy("city", "town", { value: { id: "a", city: "Sofia" }, mine: { city: null } })).toEqual({
      next: item({ value: { id: "a", city: "Sofia", town: "Sofia" }, mine: { city: null, town: null } }),
      copies: [{ place: "value", value: "Sofia", file: null }],
    });
  });

  it("leaves an item with nothing to copy as it is", () => {
    expect(copy("city", "town", {})).toBeNull();
    expect(copy("city", "town", { value: { id: "a", city: "" } })).toBeNull();
    expect(copy("city", "town", { value: { id: "a", city: [] }, mine: { city: null } })).toBeNull();
  });

  it("skips an item whose target has a value in either place, so it can be run again", () => {
    expect(copy("city", "town", { value: { id: "a", city: "Sofia", town: "Varna" } })).toEqual({ skip: "town has a value already" });
    expect(copy("city", "town", { value: { id: "a", city: "Sofia", town: "Varna" }, mine: { town: null } })).toEqual({ skip: "town has a value already" });
    expect(copy("city", "town", { value: { id: "a", city: "Sofia" }, mine: { town: "Ruse" } })).toEqual({ skip: "town has a value already" });
    // An empty list is no value.
    expect(copy("city", "town", { value: { id: "a", city: "Sofia", town: [] } })).toMatchObject({ next: { value: { town: "Sofia" } } });
    expect(copy("city", "tip", { value: { id: "a", city: "Sofia", tip: "left" } })).toEqual({ skip: "tip has a value already" });
  });

  it("skips an item with something in the way of a nested target", () => {
    expect(copy("city", "home.city", { value: { id: "a", city: "Sofia", home: "flat" } })).toEqual({ skip: "home has a value where home.city goes" });
    expect(copy("city", "home.city", { value: { id: "a", city: "Sofia", home: { street: "Main" } } })).toMatchObject({
      next: { value: { home: { street: "Main", city: "Sofia" } } },
    });
    expect(copy("city", "address.city", { value: { id: "a", city: "Sofia", address: "Main 1" } })).toEqual({
      skip: "address has a value where address.city goes",
    });
  });

  it("reads the value as data.save does, and skips it when it doesn't fit or would lose part of it", () => {
    expect(copy("size", "code", { value: { id: "a", size: 5 } })).toMatchObject({ next: { value: { code: "5" } } });
    expect(copy("code", "count", { value: { id: "a", code: "12" } })).toMatchObject({ next: { value: { count: 12 } } });
    expect(copy("city", "size", { value: { id: "a", city: "Sofia" } })).toEqual({ skip: "city isn't a number, as size reads it" });
    expect(copy("code", "count", { value: { id: "a", code: "012" } })).toEqual({ skip: "code would be cut short or changed in count" });
    expect(copy("note", "town", { value: { id: "a", note: "x".repeat(1001) } })).toEqual({ skip: "note would be cut short or changed in town" });
    // Skipped whole: what pipelines wrote fits, what the user set doesn't.
    expect(copy("code", "count", { value: { id: "a", code: "12" }, mine: { code: "twelve" } })).toEqual({ skip: "code isn't a number, as count reads it" });
    expect(copy("at", "day", { value: { id: "a", at: "2026-12-02T10:00:00.000Z" } })).toEqual({ skip: "at would be cut short or changed in day" });
    expect(copy("day", "at", { value: { id: "a", day: "2026-12-02" } })).toMatchObject({ next: { value: { at: "2026-12-02T00:00:00.000Z" } } });
  });

  it("skips an encrypted value it finds, as it can't open it", () => {
    expect(copy("city", "town", { value: { id: "a", city: { $sealed: { at: "x", ciphertext: "c" } } } })).toEqual({ skip: "city is an encrypted value" });
  });

  it("gives a stored file for the caller to copy, its reference where the copy goes", () => {
    const file = { id: "0b6ad7c6-4a3b-4d84-9b3c-7a8f1c2d3e4f", name: "a.png", mime: "image/png", size: 10 };
    expect(copy("photo", "doc", { value: { id: "a", photo: file } })).toEqual({
      next: item({ value: { id: "a", photo: file, doc: file } }),
      copies: [{ place: "value", value: file, file }],
    });
    expect(copy("photo", "doc", { value: { id: "a", photo: "not a file" } })).toEqual({ skip: "photo isn't a stored file" });
  });
});
