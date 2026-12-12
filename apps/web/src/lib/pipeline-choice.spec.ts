import { type PipelineSummaryView } from "@realentity/storm-shared";
import { describe, expect, it } from "vitest";
import { pipelineChoice } from "./pipeline-choice";

const pipeline = (acronym: string, app: { appId: string; acronym: string }): PipelineSummaryView => ({
  pipelineId: `${acronym}-id`,
  name: `The ${acronym}`,
  acronym,
  enabled: false,
  essential: false,
  autoApprove: false,
  currentVersion: 1,
  hasDraft: false,
  app: { ...app, name: app.acronym },
  dateCreated: "2026-12-05T08:00:00.000Z",
  dateUpdated: "2026-12-05T08:00:00.000Z",
});

// M74-T2c2: a picked pipeline is written by its acronym; another App's as app/pipeline; shown by its title
describe("a pipeline as a picker writes it", () => {
  const bills = { appId: "a-bills", acronym: "bills" };

  it("its own App's by its acronym", () => {
    expect(pipelineChoice(pipeline("due_soon", bills), "a-bills")).toEqual({ id: "due_soon-id", name: "The due_soon", ref: "due_soon" });
  });

  it("another App's as app/pipeline, and any to a text in no App yet (a new App's)", () => {
    expect(pipelineChoice(pipeline("due_soon", bills), "a-papers").ref).toBe("bills/due_soon");
    expect(pipelineChoice(pipeline("due_soon", bills), null).ref).toBe("bills/due_soon");
  });
});
