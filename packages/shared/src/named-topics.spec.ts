import { namedTopics, type PipelineDefinition } from "./pipeline";

// M74-T6a2: the topics a pipeline names by acronym, whose ids its version holds
describe("namedTopics", () => {
  const steps = (...list: { type: string; with: Record<string, unknown> }[]) => list.map((s, i) => ({ id: `s${i}`, ...s })) as PipelineDefinition["steps"];

  it("takes the topics' lists of the topic and source steps, and a draft's one topic, each with where", () => {
    expect(
      namedTopics({
        steps: steps(
          { type: "topic.match", with: { topics: ["acme", "billing"] } },
          { type: "topic.extract", with: { topics: ["acme"] } },
          { type: "topic.tidy", with: { topics: ["tidy_one"] } },
          { type: "git.changes", with: { topics: ["code"] } },
          { type: "drive.changes", with: { topics: ["docs"] } },
          { type: "email.draftReply", with: { topic: "acme" } },
          { type: "email.draftFollowUp", with: { topic: "billing" } },
        ),
      }),
    ).toEqual([
      { acronym: "acme", path: "steps[0].with.topics[0]" },
      { acronym: "billing", path: "steps[0].with.topics[1]" },
      { acronym: "acme", path: "steps[1].with.topics[0]" },
      { acronym: "tidy_one", path: "steps[2].with.topics[0]" },
      { acronym: "code", path: "steps[3].with.topics[0]" },
      { acronym: "docs", path: "steps[4].with.topics[0]" },
      { acronym: "acme", path: "steps[5].with.topic" },
      { acronym: "billing", path: "steps[6].with.topic" },
    ]);
  });

  it("leaves out a draft's auto and none, no list, and another step's topic", () => {
    expect(
      namedTopics({
        steps: steps(
          { type: "email.draftReply", with: { topic: "auto" } },
          { type: "email.draftFollowUp", with: { topic: "none" } },
          { type: "email.draftReply", with: {} },
          { type: "topic.match", with: {} },
          { type: "topic.apply", with: { topics: ["acme"], topic: "acme" } },
        ),
      }),
    ).toEqual([]);
  });
});
