import { fromStored, renamedKeys, toStored } from "./stored-values";

// M74-T5b2: a data item's values stored by field ids, the rest as it came; read back exactly as written.
describe("a data item's values as stored", () => {
  const paths: [string, string][] = [
    ["title", "id-title"],
    ["due", "id-due"],
    ["issuer.name", "id-issuer-name"],
    ["issuer.address.city", "id-city"],
    ["tags", "id-tags"],
  ];
  const fields = new Map(paths);
  const ids = new Map(paths.map(([path, id]) => [id, path]));

  const cases: [string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>][] = [
    ["its fields by their ids", { title: "A", due: "2026-12-01" }, { "id-title": "A", "id-due": "2026-12-01" }, {}],
    ["a key no field names, as it came", { title: "A", note: { kept: [1, 2] } }, { "id-title": "A" }, { note: { kept: [1, 2] } }],
    ["null is a value; a field missing isn't", { title: null }, { "id-title": null }, {}],
    ["a list, an object: the field's value whole", { tags: ["a", "b"], issuer: { name: "X" } }, { "id-tags": ["a", "b"], "id-issuer-name": "X" }, {}],
    ["what held only fields goes; what holds more stays", { issuer: { name: "X", vat: "1", address: { city: "Y" } } }, { "id-issuer-name": "X", "id-city": "Y" }, { issuer: { vat: "1" } }],
    ["a holder empty as it came stays", { issuer: {} }, {}, { issuer: {} }],
    ["a holder that isn't an object: no field in it", { issuer: "X" }, {}, { issuer: "X" }],
    ["a sealed value as it is", { title: { $sealed: { at: "x", ciphertext: "y" } } }, { "id-title": { $sealed: { at: "x", ciphertext: "y" } } }, {}],
    ["nothing", {}, {}, {}],
  ];

  it.each(cases)("%s", (_, value, byId, extra) => {
    const stored = toStored(value, fields);
    expect(stored).toEqual({ byId, extra });
    // Read back as it was written, and stored again as it was.
    expect(fromStored(stored, ids)).toEqual(value);
    expect(toStored(fromStored(stored, ids), fields)).toEqual(stored);
  });

  it("a field inside another field's object is its own", () => {
    const nested = new Map([
      ["issuer", "id-issuer"],
      ["issuer.name", "id-name"],
    ]);
    const value = { issuer: { name: "X", vat: "1" } };
    const stored = toStored(value, nested);
    expect(stored).toEqual({ byId: { "id-name": "X", "id-issuer": { vat: "1" } }, extra: {} });
    expect(fromStored(stored, new Map([...nested].map(([p, id]) => [id, p])))).toEqual(value);
  });

  it("leaves out an id no field has any more; changes nothing it was given", () => {
    const stored = { byId: { "id-title": "A", "id-gone": "B" }, extra: { note: "n" } };
    const given = structuredClone(stored);
    expect(fromStored(stored, ids)).toEqual({ title: "A", note: "n" });
    expect(stored).toEqual(given);
    const value = { issuer: { name: "X" } };
    toStored(value, fields);
    expect(value).toEqual({ issuer: { name: "X" } });
  });

  it("renames keys through a map, leaving out one it hasn't", () => {
    expect(renamedKeys({ due: "a", paid: "b" }, new Map([["due", "id-due"]]))).toEqual({ "id-due": "a" });
  });
});
