import { NotFoundException } from "@nestjs/common";
import { boundChanges, keptAsHeld, resolvePipelineRefs } from "./pipeline-refs";

// M72-T10 (references by id): the pipelines a version's text names, bound by id
describe("resolvePipelineRefs", () => {
  const jobs = { pipelineId: "p-jobs", name: "Jobs" };
  const digest = { pipelineId: "p-digest", name: "Weekly digest" };
  const renamed = { pipelineId: "p-old", name: "Jobs daily" };

  it("a name new in the text is the pipeline of that name, or none", () => {
    expect(resolvePipelineRefs(["Jobs", "Later"], null, [jobs])).toEqual({ pipelines: { Jobs: "p-jobs" }, questions: [], unbound: ["Later"] });
  });

  it("keeps the one held, under its name now, though another has the name it had", () => {
    const held = { named: ["Jobs"], refs: { Jobs: "p-old" } };
    expect(resolvePipelineRefs(["Jobs daily"], held, [jobs, renamed])).toEqual({ pipelines: { "Jobs daily": "p-old" }, questions: [], unbound: [] });
  });

  it("asks when the text gives the name the held one had, with what has that name now", () => {
    const held = { named: ["Jobs"], refs: { Jobs: "p-old" } };
    const { pipelines, questions } = resolvePipelineRefs(["Jobs"], held, [jobs, renamed]);
    expect(pipelines).toEqual({});
    expect(questions).toEqual([
      {
        message: '"Jobs" is "Jobs daily" now, and "Jobs" another pipeline: choose which it is',
        question: { reference: "pipeline", text: "Jobs", held: { id: "p-old", name: "Jobs daily" }, match: { id: "p-jobs", name: "Jobs" } },
      },
    ]);
    expect(resolvePipelineRefs(["Jobs"], held, [renamed]).questions[0].message).toBe('"Jobs" is "Jobs daily" now: choose which it is');
  });

  it("asks when a name bound to none when it was saved names a pipeline now (A2, A3)", () => {
    const held = { named: ["Weekly digest"], refs: {} };
    expect(resolvePipelineRefs(["Weekly digest"], held, [digest]).questions).toEqual([
      {
        message: '"Weekly digest" named no pipeline when this was saved, and names one now: choose whether it is the one',
        question: { reference: "pipeline", text: "Weekly digest", held: null, match: { id: "p-digest", name: "Weekly digest" } },
      },
    ]);
    expect(resolvePipelineRefs(["Weekly digest"], held, [])).toEqual({ pipelines: {}, questions: [], unbound: ["Weekly digest"] });
  });

  it("a version from before M39 held its names: found by them", () => {
    expect(resolvePipelineRefs(["Jobs"], { named: ["Jobs"], refs: null }, [jobs]).pipelines).toEqual({ Jobs: "p-jobs" });
  });

  it("one held that is gone is held no more", () => {
    expect(resolvePipelineRefs(["Jobs"], { named: ["Jobs"], refs: { Jobs: "p-gone" } }, [jobs]).questions).toHaveLength(1);
    expect(resolvePipelineRefs(["Later"], { named: [], refs: { Later: "p-gone" } }, [])).toEqual({ pipelines: {}, questions: [], unbound: ["Later"] });
  });

  it("what is chosen wins: a pipeline of the user's, or none; another is refused", () => {
    const held = { named: ["Jobs"], refs: { Jobs: "p-old" } };
    expect(resolvePipelineRefs(["Jobs"], held, [jobs, renamed], { Jobs: "p-jobs" })).toEqual({ pipelines: { Jobs: "p-jobs" }, questions: [], unbound: [] });
    expect(resolvePipelineRefs(["Jobs"], held, [jobs, renamed], { Jobs: null })).toEqual({ pipelines: {}, questions: [], unbound: ["Jobs"] });
    expect(() => resolvePipelineRefs(["Jobs"], held, [jobs], { Jobs: "p-theirs" })).toThrow(NotFoundException);
  });
});

describe("boundChanges", () => {
  it("one line for each name bound otherwise", () => {
    const names = { "p-jobs": "Jobs", "p-old": "Jobs daily" };
    expect(boundChanges({ Jobs: "p-old", Same: "p-jobs" }, { Jobs: "p-jobs", Same: "p-jobs", Later: "p-old" }, names)).toEqual([
      '"Jobs" is the pipeline "Jobs"',
      '"Later" is the pipeline "Jobs daily"',
    ]);
    expect(boundChanges({ Jobs: "p-jobs" }, {}, names)).toEqual(['"Jobs" is no pipeline']);
    expect(boundChanges(undefined, {}, names)).toEqual([]);
  });
});

// M72-T10 (decided 2026-12-04): a save of several asks nothing, it keeps what would be asked as it is held
describe("keptAsHeld", () => {
  it("binds the one held, leaves a name bound to none so, and says each", () => {
    const pipelines = [
      { pipelineId: "p-jobs", name: "Jobs" },
      { pipelineId: "p-old", name: "Jobs daily" },
      { pipelineId: "p-digest", name: "Weekly digest" },
    ];
    const held = { named: ["Jobs", "Weekly digest", "Later"], refs: { Jobs: "p-old" } };
    const resolved = resolvePipelineRefs(["Jobs", "Weekly digest", "Later"], held, pipelines);
    expect(resolved.questions).toHaveLength(2);
    expect(keptAsHeld(resolved)).toEqual({
      pipelines: { Jobs: "p-old" },
      questions: [],
      unbound: ["Later", "Weekly digest"],
      kept: ['"Jobs" kept as the pipeline it was, "Jobs daily"', '"Weekly digest" left with no pipeline, as it was: choose it in the editor'],
    });
  });
});
