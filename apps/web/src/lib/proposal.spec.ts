import { describe, expect, it } from "vitest";
import { changeOf } from "./proposal";

// M72-T10: the builder's card says by id what a part changes
describe("changeOf", () => {
  it("the saved one it changes, under its name now; a rename said", () => {
    expect(changeOf("a-1", "Reading list", "Reading list")).toEqual({ id: "a-1", nameNow: "Reading list", renamed: false });
    expect(changeOf("a-1", "Reading list", "Reading log")).toEqual({ id: "a-1", nameNow: "Reading list", renamed: true });
  });

  it("nothing for a new one", () => {
    expect(changeOf(null, null, "Reading list")).toBeNull();
    expect(changeOf("a-1", null, "Reading list")).toBeNull();
    expect(changeOf(null, "Reading list", "Reading list")).toBeNull();
  });
});
