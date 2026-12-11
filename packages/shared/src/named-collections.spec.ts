import { namedCollections, type PipelineDefinition } from "./pipeline";

// M74-T6d2: the collections a pipeline names by acronym, whose ids its version holds
describe("namedCollections", () => {
  const steps = (...list: { type: string; with: Record<string, unknown> }[]) => list.map((s, i) => ({ id: `s${i}`, ...s })) as PipelineDefinition["steps"];

  it("takes data.save's and data.history's collection and data.dedupe's againstCollection, each with where", () => {
    expect(
      namedCollections({
        steps: steps(
          { type: "data.dedupe", with: { from: "{{x.items}}", key: "id", againstCollection: "follow_ups" } },
          { type: "data.save", with: { items: "{{s0.items}}", collection: "follow_ups", key: "id" } },
          { type: "data.history", with: { items: "{{s1.added}}", collection: "listing_prices", key: "url", value: "price" } },
        ),
      }),
    ).toEqual([
      { acronym: "follow_ups", path: "steps[0].with.againstCollection" },
      { acronym: "follow_ups", path: "steps[1].with.collection" },
      { acronym: "listing_prices", path: "steps[2].with.collection" },
    ]);
  });

  it("leaves out a template, nothing given, data.save into a type, and another step's collection", () => {
    expect(
      namedCollections({
        steps: steps(
          { type: "data.save", with: { items: "{{x.items}}", collection: "{{trigger.collection}}", key: "id" } },
          { type: "data.save", with: { items: "{{x.items}}", type: "job" } },
          { type: "data.dedupe", with: { from: "{{x.items}}", key: "id" } },
          { type: "data.filter", with: { items: "{{x.items}}", collection: "prices", againstCollection: "prices" } },
        ),
      }),
    ).toEqual([]);
  });
});
