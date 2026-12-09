import { namedRecipes, type PipelineDefinition } from "./pipeline";

// M74-T6c2: the site recipes a pipeline names by acronym, whose ids its version holds
describe("namedRecipes", () => {
  const steps = (...list: { type: string; with: Record<string, unknown> }[]) => list.map((s, i) => ({ id: `s${i}`, ...s })) as PipelineDefinition["steps"];

  it("takes browser.extract's recipes and browser.details' recipe, each with where", () => {
    expect(
      namedRecipes({
        steps: steps(
          { type: "browser.extract", with: { recipes: ["jobs_search", "tenders_search"] } },
          { type: "browser.details", with: { recipe: "jobs_search", items: "{{s0.items}}" } },
        ),
      }),
    ).toEqual([
      { acronym: "jobs_search", path: "steps[0].with.recipes[0]" },
      { acronym: "tenders_search", path: "steps[0].with.recipes[1]" },
      { acronym: "jobs_search", path: "steps[1].with.recipe" },
    ]);
  });

  it("leaves out a template, nothing given, browser.teach's recipe (it makes it) and another step's recipe", () => {
    expect(
      namedRecipes({
        steps: steps(
          { type: "browser.extract", with: { recipes: ["{{trigger.recipe}}"] } },
          { type: "browser.details", with: { recipe: "{{trigger.recipe}}" } },
          { type: "browser.extract", with: {} },
          { type: "browser.teach", with: { recipe: "jobs_search", url: "https://jobs.example/" } },
          { type: "data.save", with: { recipe: "jobs_search", recipes: ["jobs_search"] } },
        ),
      }),
    ).toEqual([]);
  });
});
