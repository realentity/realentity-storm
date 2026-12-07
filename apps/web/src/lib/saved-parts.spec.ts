import { AppDefinitionSchema } from "@realentity/storm-shared";
import { describe, expect, it } from "vitest";
import { NOTHING_SAVED, ownTitle, savedParts } from "./saved-parts";

// M74-T4c: what the saved App has keeps its acronyms; the designer renames it by its title
describe("the saved App's parts (M74-T4c)", () => {
  const definition = AppDefinitionSchema.parse({
    title: "Jobs",
    types: {
      job: {
        key: "url",
        fields: { url: { type: "url", required: true }, "company.name": { type: "text" } },
        stages: { field: "status", initial: "new", states: ["new", "applied"], moves: [{ from: "new", to: ["applied"], by: ["me"] }] },
      },
      note: { key: "id", fields: { id: { type: "text" } } },
    },
  });

  it("lists its types, fields (the stage's too) and states", () => {
    const saved = savedParts(definition);
    expect([...saved.types]).toEqual(["job", "note"]);
    expect([...saved.fields]).toEqual(["job.url", "job.company.name", "job.status", "note.id"]);
    expect([...saved.states]).toEqual(["job:new", "job:applied"]);
  });

  it("has none for an App not saved yet", () => {
    expect(savedParts(null)).toBe(NOTHING_SAVED);
    expect(savedParts(undefined).types.size).toBe(0);
  });

  it("writes a title only when it says more than the one made from the acronym", () => {
    expect(ownTitle("Bills to pay", "Bill")).toBe("Bills to pay");
    expect(ownTitle("  Bills to pay ", "Bill")).toBe("Bills to pay");
    expect(ownTitle("Bill", "Bill")).toBeUndefined();
    expect(ownTitle(" Bill ", "Bill")).toBeUndefined();
    expect(ownTitle("", "Bill")).toBeUndefined();
    expect(ownTitle("bill", "Bill")).toBe("bill");
  });
});
