import { describe, expect, it } from "vitest";
import { loose, looseStateTitle, looseTypeTitle } from "./loose-app";
import { newPart } from "./naming";
import { setStateTitle } from "@realentity/storm-shared";

// M74-T4b2: a new type, field or state is named as people read it; its key is the acronym made from that
describe("naming a new part (M74-T4b2)", () => {
  it("makes the acronym from what was typed, keeping it as the title when the made one says it otherwise", () => {
    expect(newPart("Job offer", [])).toEqual({ key: "job_offer", title: undefined });
    expect(newPart("  Due date ", [])).toEqual({ key: "due_date", title: undefined });
    expect(newPart("Due Date", [])).toEqual({ key: "due_date", title: "Due Date" });
    expect(newPart("Offers (2026)", [])).toEqual({ key: "offers_2026", title: "Offers (2026)" });
    expect(newPart("Дата", [])).toEqual({ key: "data", title: "Дата" });
  });

  it("takes a key as it is, and one written another way as its acronym, without a title", () => {
    expect(newPart("due_date", [])).toEqual({ key: "due_date", title: undefined });
    expect(newPart("company.name", [])).toEqual({ key: "company.name", title: undefined });
    expect(newPart("issuerKey", [])).toEqual({ key: "issuer_key", title: undefined });
    expect(newPart("JobOffer", [])).toEqual({ key: "job_offer", title: undefined });
    expect(newPart("To-do", [])).toEqual({ key: "to_do", title: undefined });
  });

  it("refuses nothing, no letters or digits, and a key taken", () => {
    expect(newPart("   ", [])).toEqual({ problem: "" });
    expect(newPart("--", [])).toEqual({ problem: "Use letters or digits" });
    expect(newPart("Job offer", ["job_offer"])).toEqual({ problem: "job_offer is taken" });
  });
});

describe("titles in the designer (M74-T4b2)", () => {
  const SOURCE = `title: Jobs
types:
  job_offer:
    key: url
    fields: { url: { type: url } }
    stages:
      field: status
      initial: new
      states: [new, in_review]
      moves: []
  bill:
    title: Bills to pay
    key: id
    fields: { id: { type: text } }
`;

  it("reads a type's and a state's title, else makes one from the acronym", () => {
    const app = loose(SOURCE);
    const [[, job], [, bill]] = app.types;
    expect(looseTypeTitle("job_offer", job)).toBe("Job offer");
    expect(looseTypeTitle("bill", bill)).toBe("Bills to pay");
    expect(looseStateTitle(job, "in_review")).toBe("In review");
    expect(looseStateTitle(loose(setStateTitle(SOURCE, "job_offer", "in_review", "Being read")).types[0][1], "in_review")).toBe("Being read");
  });

  it("writes a state's title into its stage's titles, and takes it out again", () => {
    const titled = setStateTitle(SOURCE, "job_offer", "in_review", "Being read");
    expect(titled).toContain("titles: { in_review: Being read }");
    const both = setStateTitle(titled, "job_offer", "new", "Fresh");
    expect(loose(both).types[0][1].stages?.titles).toEqual({ in_review: "Being read", new: "Fresh" });
    const back = setStateTitle(setStateTitle(both, "job_offer", "new", ""), "job_offer", "in_review", " ");
    expect(back).not.toContain("titles");
    expect(() => setStateTitle(SOURCE, "bill", "new", "x")).toThrow(/no stages/);
  });
});
