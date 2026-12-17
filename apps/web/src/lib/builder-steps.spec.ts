import { describe, expect, it } from "vitest";
import { stepsSummary, stepWords } from "./builder-steps";

describe("the steps under an answer, in words (M72-T9)", () => {
  it("a tool's step in words; one it doesn't know by its name", () => {
    expect(stepWords("read_step")).toBe("Read the steps");
    expect(stepWords("read_pages")).toBe("Read the pages' format");
    expect(stepWords("edit_part")).toBe("Changed");
    expect(stepWords("something_new")).toBe("something_new");
  });

  it("how many, and how many failed", () => {
    expect(stepsSummary([{ failed: false }])).toBe("1 step");
    expect(stepsSummary([{ failed: false }, { failed: true }, { failed: false }, { failed: false }])).toBe("4 steps, 1 failed");
  });
});
