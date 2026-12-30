import { empty, order } from "./public-data.service";

// M81-T7 (mutation testing): how a list is sorted, and what counts as no value
describe("the public data API's helpers", () => {
  it("sorts numbers as numbers and the rest as text, a missing value last either way", () => {
    expect([10, 9, 100].sort((a, b) => order(a, b, false))).toEqual([9, 10, 100]);
    expect([10, 9, 100].sort((a, b) => order(a, b, true))).toEqual([100, 10, 9]);
    expect(["b", "a", "C"].sort((a, b) => order(a, b, false))).toEqual(["a", "b", "C"]);
    expect(["b", null, "a", ""].sort((a, b) => order(a, b, false))).toEqual(["a", "b", null, ""]);
    expect(["b", null, "a", ""].sort((a, b) => order(a, b, true))).toEqual(["b", "a", null, ""]);
    expect(order(null, undefined, false)).toBe(0);
    expect(order("", "a", true)).toBe(1);
    expect(order("a", undefined, true)).toBe(-1);
    // A number beside a text, and a yes or no: as text.
    expect(order(5, "40", false)).toBeGreaterThan(0);
    expect([true, false].sort((a, b) => order(a, b, false))).toEqual([false, true]);
    expect(order(["b"], ["a"], false)).toBeGreaterThan(0);
  });

  it("counts missing, null, an empty text and an empty list as no value", () => {
    for (const value of [undefined, null, "", []]) expect(empty(value)).toBe(true);
    for (const value of ["me", 0, false, ["x"], {}]) expect(empty(value)).toBe(false);
  });
});
