import { namedCollections, type PipelineDefinition } from "./pipeline";

// M74-T6d2: the collections a pipeline names by acronym, whose ids its version holds (M77-T4: data.history's only)
describe("namedCollections", () => {
  const steps = (...list: { type: string; with: Record<string, unknown> }[]) => list.map((s, i) => ({ id: `s${i}`, ...s })) as PipelineDefinition["steps"];

  it("takes data.history's collection, each with where", () => {
    expect(
      namedCollections({
        steps: steps(
          { type: "data.history", with: { items: "{{x.items}}", collection: "listing_prices", key: "url", value: "price" } },
          { type: "data.history", with: { items: "{{x.items}}", collection: "bill_amounts", key: "url", value: "price" } },
        ),
      }),
    ).toEqual([
      { acronym: "listing_prices", path: "steps[0].with.collection" },
      { acronym: "bill_amounts", path: "steps[1].with.collection" },
    ]);
  });

  it("leaves out a template, nothing given, and another step's collection (data.save's and data.dedupe's are retired)", () => {
    expect(
      namedCollections({
        steps: steps(
          { type: "data.history", with: { items: "{{x.items}}", collection: "{{trigger.collection}}", key: "id", value: "n" } },
          { type: "data.save", with: { items: "{{x.items}}", collection: "follow_ups", key: "id" } },
          { type: "data.dedupe", with: { from: "{{x.items}}", key: "id", againstCollection: "follow_ups" } },
          { type: "data.save", with: { items: "{{x.items}}", type: "job" } },
          { type: "data.dedupe", with: { from: "{{x.items}}", key: "id" } },
          { type: "data.filter", with: { items: "{{x.items}}", collection: "prices", againstCollection: "prices" } },
        ),
      }),
    ).toEqual([]);
  });
});
