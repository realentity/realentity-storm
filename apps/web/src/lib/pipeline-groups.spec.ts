import { type PipelineSummaryView } from "@realentity/storm-shared";
import { describe, expect, it } from "vitest";
import { groupByApp } from "./pipeline-groups";

const pipeline = (name: string, app: string): PipelineSummaryView => ({
  pipelineId: `${name}-id`,
  name,
  acronym: name.toLowerCase().replaceAll(" ", "_"),
  enabled: false,
  essential: false,
  autoApprove: false,
  currentVersion: 1,
  hasDraft: false,
  app: { appId: `${app}-id`, name: app, acronym: app.toLowerCase() },
  dateCreated: "2026-11-15T08:00:00.000Z",
  dateUpdated: "2026-11-15T08:00:00.000Z",
});

const ALL = [
  pipeline("Weekly digest", "Weekly digest"),
  pipeline("Read paper", "Papers"),
  pipeline("Paper from Telegram", "Papers"),
  pipeline("Bills due", "bills"),
  pipeline("Check monitors", "Monitors"),
];

const shape = (query?: string) => groupByApp(ALL, query).map((g) => [g.app.name, g.pipelines.map((p) => p.name)]);

describe("the pipelines list by App", () => {
  it("Apps by name (any case); each one's pipelines by name", () => {
    expect(shape()).toEqual([
      ["bills", ["Bills due"]],
      ["Monitors", ["Check monitors"]],
      ["Papers", ["Paper from Telegram", "Read paper"]],
      ["Weekly digest", ["Weekly digest"]],
    ]);
  });

  it("finds by a pipeline's name or its App's; an App left without any is gone", () => {
    expect(shape("telegram")).toEqual([["Papers", ["Paper from Telegram"]]]);
    expect(shape("  PAPERS ")).toEqual([["Papers", ["Paper from Telegram", "Read paper"]]]);
    expect(shape("digest")).toEqual([["Weekly digest", ["Weekly digest"]]]);
    expect(shape("nothing like it")).toEqual([]);
  });
});
