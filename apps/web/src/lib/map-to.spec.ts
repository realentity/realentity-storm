import { describe, expect, it } from "vitest";
import { pastedItems, triedItems } from "./map-to";

// M75-T2: the mapper's sample, from the last try or pasted
describe("the mapper's sample (M75-T2)", () => {
  const outputs = { fetch: { items: [{ id: 1 }, { id: 2 }], status: 200, page: { next: null } }, rows: [{ id: 3 }] };

  it("takes what the step's items names in the last try", () => {
    expect(triedItems("{{fetch.items}}", outputs)).toEqual([{ id: 1 }, { id: 2 }]);
    expect(triedItems(" {{ fetch.items }} ", outputs)).toEqual([{ id: 1 }, { id: 2 }]);
    // A step's output that is a list itself.
    expect(triedItems("{{rows}}", outputs)).toEqual([{ id: 3 }]);
  });

  it("takes nothing when it names nothing there, or not a list", () => {
    expect(triedItems("{{fetch.status}}", outputs)).toBeNull();
    expect(triedItems("{{fetch.nope}}", outputs)).toBeNull();
    expect(triedItems("{{fetch.page.next}}", outputs)).toBeNull();
    expect(triedItems("{{fetch.items.length}}", outputs)).toBeNull();
    expect(triedItems("{{other.items}}", outputs)).toBeNull();
    expect(triedItems("{{fetch.toString}}", outputs)).toBeNull();
    expect(triedItems("{{fetch.items}} and more", outputs)).toBeNull();
    expect(triedItems([{ id: 1 }], outputs)).toBeNull();
    expect(triedItems(undefined, outputs)).toBeNull();
  });

  it("reads JSON pasted: a list of items or one item", () => {
    expect(pastedItems('[{"id": 1}, {"id": 2}]')).toEqual([{ id: 1 }, { id: 2 }]);
    expect(pastedItems('{"id": 1}')).toEqual([{ id: 1 }]);
    expect(pastedItems("  ")).toEqual([]);
    expect(pastedItems("{id: 1}")).toMatch(/^isn't JSON: /);
    expect(pastedItems("3")).toBe("is JSON, but neither a list of items nor an item (an object)");
    expect(pastedItems("null")).toBe("is JSON, but neither a list of items nor an item (an object)");
  });
});
