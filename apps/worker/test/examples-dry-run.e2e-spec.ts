import { exampleFiles, examplePipelineFiles, exampleYaml } from "@realentity/storm-shared/example-files";
import { readAppPackage, type AppDefinition } from "@realentity/storm-shared";
import { DryRuns, EMPTY_EVENT, problemsOf, type SavedPipeline } from "./support/dry-run";

jest.setTimeout(120_000);

interface Installed {
  /** "Bills", or the file of a pipeline of Storm's own Apps. */
  example: string;
  pipelines: SavedPipeline[];
}

// M71-I1: every example, its App installed with the others, each pipeline run as a dry run on the generic steps: the data
// steps and the LLM steps real (with a stand-in model), what reaches outside a stand-in giving what its schema says
describe("every example runs as a dry run", () => {
  const runs = new DryRuns();
  const installed: Installed[] = [];

  const packages = Object.entries(exampleFiles()).map(([id, text]) => ({ id, documents: readAppPackage(text).documents }));
  const inApps = new Set(packages.flatMap((p) => p.documents.flatMap((d) => (d.key ? [`${d.key}.yaml`] : []))));
  const ofSystemApps = examplePipelineFiles().filter((file) => !inApps.has(file));

  beforeAll(async () => {
    await runs.start();
    // Every App first, so one App's uses of another's types find it.
    const apps: { id: string; app: AppDefinition; sources: string[] }[] = [];
    for (const { id, documents } of packages) {
      apps.push({ id, app: await runs.installApp(documents[0].source), sources: documents.slice(1).map((d) => d.source) });
    }
    for (const { id, app, sources } of apps) installed.push({ example: id, pipelines: await runs.save(sources, app) });
    for (const file of ofSystemApps) installed.push({ example: file, pipelines: await runs.save([exampleYaml(file)]) });
  });

  afterAll(() => runs.stop());

  it("has every example App and the pipelines of Storm's own Apps", () => {
    expect(packages.length).toBeGreaterThanOrEqual(24);
    expect(ofSystemApps).toEqual(expect.arrayContaining(["daily-digest.yaml", "topic-upkeep.yaml"]));
  });

  const examples = [...packages.map((p) => p.id), ...ofSystemApps];
  it.each(examples)("%s: each pipeline's dry run is DONE, no step failed", async (example) => {
    const { pipelines } = installed.find((i) => i.example === example)!;
    expect(pipelines.length).toBeGreaterThan(0);
    expect(await problemsOf(runs, pipelines)).toEqual([]);
  });

  it("the pipelines Try can't run with an example event are still there", () => {
    const acronyms = installed.flatMap((i) => i.pipelines.map((p) => p.definition.acronym));
    expect(acronyms).toEqual(expect.arrayContaining(Object.keys(EMPTY_EVENT)));
  });
});
