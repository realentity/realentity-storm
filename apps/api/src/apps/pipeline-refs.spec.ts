import { NotFoundException } from "@nestjs/common";
import { boundChanges, keptAsHeld, pipelineNamed, resolvePipelineRefs } from "./pipeline-refs";

// M74-T2c2: a reference is a pipeline's acronym: its own App's, else one of no App's; app/pipeline, another App's
describe("pipelineNamed", () => {
  const ownJobs = { pipelineId: "p-own", name: "Jobs", acronym: "jobs", appId: "a-own" };
  const looseJobs = { pipelineId: "p-loose", name: "Jobs", acronym: "jobs", appId: null };
  const otherJobs = { pipelineId: "p-other", name: "Jobs", acronym: "jobs", appId: "a-other" };
  const digest = { pipelineId: "p-digest", name: "Digest", acronym: "digest", appId: null };
  const all = [ownJobs, looseJobs, otherJobs, digest];
  const apps = new Map([
    ["own", "a-own"],
    ["other", "a-other"],
  ]);

  it("bare: its App's, which wins over one of no App's; else one of no App's", () => {
    expect(pipelineNamed("jobs", { appId: "a-own", apps }, all)).toBe(ownJobs);
    expect(pipelineNamed("jobs", { appId: "a-own", apps }, [looseJobs, otherJobs])).toBe(looseJobs);
    expect(pipelineNamed("digest", { appId: "a-own", apps }, all)).toBe(digest);
    expect(pipelineNamed("jobs", { appId: null, apps }, all)).toBe(looseJobs);
  });

  it("never another App's, unless written app/pipeline", () => {
    expect(pipelineNamed("jobs", { appId: "a-third", apps }, [ownJobs, otherJobs])).toBeNull();
    expect(pipelineNamed("other/jobs", { appId: "a-own", apps }, all)).toBe(otherJobs);
    expect(pipelineNamed("own/jobs", { appId: null, apps }, all)).toBe(ownJobs);
    expect(pipelineNamed("nowhere/jobs", { appId: null, apps }, all)).toBeNull();
  });

  it("a title is no reference", () => {
    expect(pipelineNamed("Jobs", { appId: null, apps }, all)).toBeNull();
    expect(pipelineNamed("a/b/c", { appId: null, apps }, all)).toBeNull();
  });
});

// M72-T10 (references by id): the pipelines a version's text names, bound by id
describe("resolvePipelineRefs", () => {
  const jobs = { pipelineId: "p-jobs", name: "Jobs", acronym: "jobs", appId: null };
  const digest = { pipelineId: "p-digest", name: "Weekly digest", acronym: "weekly_digest", appId: null };
  const scope = { appId: null, apps: new Map<string, string>() };

  it("a reference new in the text is the pipeline it names, or none", () => {
    expect(resolvePipelineRefs(["jobs", "later"], null, [jobs], scope)).toEqual({ pipelines: { jobs: "p-jobs" }, questions: [], unbound: ["later"] });
  });

  it("keeps the one held, by id", () => {
    const held = { named: ["jobs"], refs: { jobs: "p-digest" } };
    expect(resolvePipelineRefs(["jobs"], held, [jobs, digest], scope)).toEqual({ pipelines: { jobs: "p-digest" }, questions: [], unbound: [] });
  });

  it("asks when one bound to none when it was saved names a pipeline now (A2, A3)", () => {
    const held = { named: ["weekly_digest"], refs: {} };
    expect(resolvePipelineRefs(["weekly_digest"], held, [digest], scope).questions).toEqual([
      {
        message: '"weekly_digest" named no pipeline when this was saved, and names one now: choose whether it is the one',
        question: { reference: "pipeline", text: "weekly_digest", held: null, match: { id: "p-digest", name: "Weekly digest" } },
      },
    ]);
    expect(resolvePipelineRefs(["weekly_digest"], held, [], scope)).toEqual({ pipelines: {}, questions: [], unbound: ["weekly_digest"] });
  });

  it("one held that is gone is held no more", () => {
    expect(resolvePipelineRefs(["jobs"], { named: ["jobs"], refs: { jobs: "p-gone" } }, [jobs], scope).questions).toHaveLength(1);
    expect(resolvePipelineRefs(["later"], { named: [], refs: { later: "p-gone" } }, [], scope)).toEqual({ pipelines: {}, questions: [], unbound: ["later"] });
  });

  it("what is chosen wins: a pipeline of the user's, or none; another is refused", () => {
    const held = { named: ["jobs"], refs: { jobs: "p-jobs" } };
    expect(resolvePipelineRefs(["jobs"], held, [jobs, digest], scope, { jobs: "p-digest" })).toEqual({ pipelines: { jobs: "p-digest" }, questions: [], unbound: [] });
    expect(resolvePipelineRefs(["jobs"], held, [jobs, digest], scope, { jobs: null })).toEqual({ pipelines: {}, questions: [], unbound: ["jobs"] });
    expect(() => resolvePipelineRefs(["jobs"], held, [jobs], scope, { jobs: "p-theirs" })).toThrow(NotFoundException);
  });
});

describe("boundChanges", () => {
  it("one line for each reference bound otherwise", () => {
    const names = { "p-jobs": "Jobs", "p-old": "Jobs daily" };
    expect(boundChanges({ jobs: "p-old", same: "p-jobs" }, { jobs: "p-jobs", same: "p-jobs", later: "p-old" }, names)).toEqual([
      '"jobs" is the pipeline "Jobs"',
      '"later" is the pipeline "Jobs daily"',
    ]);
    expect(boundChanges({ jobs: "p-jobs" }, {}, names)).toEqual(['"jobs" is no pipeline']);
    expect(boundChanges(undefined, {}, names)).toEqual([]);
  });
});

// M72-T10 (decided 2026-12-04): a save of several asks nothing, it keeps what would be asked as it is held
describe("keptAsHeld", () => {
  it("keeps the one held, leaves one bound to none so, and says it", () => {
    const pipelines = [
      { pipelineId: "p-jobs", name: "Jobs", acronym: "jobs", appId: null },
      { pipelineId: "p-digest", name: "Weekly digest", acronym: "weekly_digest", appId: null },
    ];
    const held = { named: ["jobs", "weekly_digest", "later"], refs: { jobs: "p-jobs" } };
    const resolved = resolvePipelineRefs(["jobs", "weekly_digest", "later"], held, pipelines, { appId: null, apps: new Map() });
    expect(resolved.questions).toHaveLength(1);
    expect(keptAsHeld(resolved)).toEqual({
      pipelines: { jobs: "p-jobs" },
      questions: [],
      unbound: ["later", "weekly_digest"],
      kept: ['"weekly_digest" left with no pipeline, as it was: choose it in the editor'],
    });
  });
});
