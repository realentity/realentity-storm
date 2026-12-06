import { AppDefinitionSchema } from "./app";
import { PipelineDefinitionSchema, shownPipeline } from "./pipeline";

// M74-T2d: an App and a pipeline are written with title:, never name:; a pipeline is shown with its App's title
describe("titles (M74-T2d)", () => {
  const types = { Note: { key: "id", fields: { id: { type: "text" } } } };

  it("reads an App's title from title:, and refuses name:", () => {
    expect(AppDefinitionSchema.parse({ title: "Notes", types }).title).toBe("Notes");
    expect(AppDefinitionSchema.safeParse({ name: "Notes", types }).success).toBe(false);
  });

  it("reads a pipeline's title from title:, and refuses name:", () => {
    const steps = [{ id: "fetch", type: "http.get", with: { url: "https://example.org" } }];
    expect(PipelineDefinitionSchema.parse({ title: "Fetch", steps }).title).toBe("Fetch");
    expect(PipelineDefinitionSchema.safeParse({ name: "Fetch", steps }).success).toBe(false);
  });

  it("shows a pipeline of an App under both titles, one of no App by its own", () => {
    expect(shownPipeline({ name: "Growth", app: { name: "Tables" } })).toBe("Tables · Growth");
    expect(shownPipeline({ name: "Growth", app: null })).toBe("Growth");
    expect(shownPipeline({ name: "Growth" })).toBe("Growth");
  });
});
