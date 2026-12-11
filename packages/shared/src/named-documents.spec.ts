import { namedDocuments, type PipelineDefinition } from "./pipeline";

// M74-T6b2: the stored documents a pipeline names by acronym, whose ids its version holds
describe("namedDocuments", () => {
  const steps = (...list: { type: string; with: Record<string, unknown> }[]) => list.map((s, i) => ({ id: `s${i}`, ...s })) as PipelineDefinition["steps"];

  it("takes a form's document and cv, file.read's document and the agent's documents, each with where", () => {
    expect(
      namedDocuments({
        steps: steps(
          { type: "browser.mapForm", with: { url: "https://jobs.example", document: "company_profile", cv: "cv_main" } },
          { type: "file.read", with: { document: "cv_main" } },
          { type: "browser.agent", with: { url: "https://jobs.example", documents: ["cv_main", "letter"] } },
        ),
      }),
    ).toEqual([
      { acronym: "company_profile", path: "steps[0].with.document" },
      { acronym: "cv_main", path: "steps[0].with.cv" },
      { acronym: "cv_main", path: "steps[1].with.document" },
      { acronym: "cv_main", path: "steps[2].with.documents[0]" },
      { acronym: "letter", path: "steps[2].with.documents[1]" },
    ]);
  });

  it("leaves out a template, nothing given, and another step's document", () => {
    expect(
      namedDocuments({
        steps: steps(
          { type: "file.read", with: { document: "{{item.document}}" } },
          { type: "browser.agent", with: { documents: ["{{trigger.cv}}"] } },
          { type: "browser.mapForm", with: {} },
          { type: "file.read", with: { artifact: "00000000-0000-4000-8000-000000000001" } },
          { type: "data.save", with: { document: "cv_main", documents: ["cv_main"] } },
          { type: "llm.extract", with: { document: "cv_main" } },
        ),
      }),
    ).toEqual([]);
  });
});
