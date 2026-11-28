import { exampleFiles, examplePipelineFiles, exampleYaml } from "@realentity/storm-shared/example-files";
import { createPrismaConnection, realEvent, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { emptyUsage, ModelRouter, type LlmClient, type LlmUsage, type StructuredRequest } from "@realentity/storm-llm";
import { readAppPackage, readAppSource, type AppDefinition, type CompiledDefinition, type EntityField } from "@realentity/storm-shared";
import { defaultCatalog, exampleTriggerData, PipelineCompiler, tryEventWanted } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { z } from "zod";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, type StepExecutor } from "../src/runner/step-executor";
import { DedupeStep, FilterStep, SaveStep } from "../src/steps/data-steps";
import { ReadStep } from "../src/steps/entity-steps";
import { HistoryStep } from "../src/steps/history-step";
import { ClassifyStep, ExtractStep, GenerateStep, ScoreStep, SummarizeStep } from "../src/steps/llm-steps";
import { AlertStep, MapStep } from "../src/steps/map-alert-steps";
import { bindSlots, createVersion } from "./support/test-steps";

jest.setTimeout(120_000);

/**
 * A value of a JSON schema, as plain as it can be: one item in each list, the first of each choice, every field there.
 * Nothing in it is real: example.com addresses, today's date.
 */
function sample(schema: Record<string, unknown>, name = ""): unknown {
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const options = (schema.anyOf ?? schema.oneOf) as Record<string, unknown>[] | undefined;
  if (options) return sample(options.find((o) => o.type !== "null") ?? options[0], name);
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) return sample(schema.allOf[0] as Record<string, unknown>, name);
  const type = Array.isArray(schema.type) ? (schema.type as string[]).find((t) => t !== "null") : (schema.type as string | undefined);
  switch (type) {
    case "object": {
      const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      return Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, sample(value, key)]));
    }
    case "array": {
      const items = (schema.items ?? {}) as Record<string, unknown>;
      return Array.from({ length: Math.max(1, Number(schema.minItems ?? 1)) }, () => sample(items, name));
    }
    case "integer":
    case "number":
      return name === "index" ? 0 : Number(schema.minimum ?? schema.exclusiveMinimum ?? 1) + (schema.exclusiveMinimum !== undefined ? 1 : 0);
    case "boolean":
      return true;
    case "string":
      return sampleText(schema, name);
    default:
      return "example";
  }
}

function sampleText(schema: Record<string, unknown>, name: string): string {
  const now = new Date();
  switch (schema.format) {
    case "date":
      return now.toISOString().slice(0, 10);
    case "date-time":
      return now.toISOString();
    case "email":
      return "someone@example.com";
    case "uri":
      return "https://example.com/item";
    case "uuid":
      return "00000000-0000-4000-8000-00000000e001";
  }
  if (/url|link|href/i.test(name)) return "https://example.com/item";
  if (/email|from|to|address/i.test(name)) return "someone@example.com";
  if (/date|at$|until|since/i.test(name)) return now.toISOString().slice(0, 10);
  const min = Number(schema.minLength ?? 0);
  return "example".padEnd(min, "x");
}

/** A value for this zod schema: `sample`'s, checked by the schema itself. */
function sampleOf<S extends z.ZodType>(schema: S): z.infer<S> {
  return schema.parse(sample(z.toJSONSchema(schema, { io: "output", unrepresentable: "any" })));
}

/** The model, for every LLM step: an answer shaped by what the step asks for. */
class PlainModel implements LlmClient {
  calls = 0;
  structured<S extends z.ZodObject>(request: StructuredRequest<S>): Promise<{ output: z.infer<S>; usage: LlmUsage }> {
    this.calls++;
    const output = sampleOf(request.schema) as Record<string, unknown>;
    // A step that asks about items ({"index":N} each) gets a result for each of them.
    const indexes = [...new Set([...request.prompt.matchAll(/"index":\s*(\d+)/g)].map(([, index]) => Number(index)))];
    if (Array.isArray(output.results) && output.results.length > 0 && indexes.length > 0) {
      output.results = indexes.map((index) => ({ ...(output.results as Record<string, unknown>[])[0], index }));
    }
    return Promise.resolve({ output: request.schema.parse(output), usage: { ...emptyUsage(), calls: 1 } });
  }
}

/** A step that reaches outside (mail, a browser, the web, Telegram, the calendar): what its output schema says it gives. */
class StandIn implements StepExecutor {
  constructor(
    readonly type: string,
    private readonly output: z.ZodType,
  ) {}
  execute(): Promise<unknown> {
    return Promise.resolve(sampleOf(this.output));
  }
}

/** A field's value in an App that has been used a while: plain, and the same "example" for a name and a ref to it. */
function fieldSample(field: EntityField): unknown {
  switch (field.type) {
    case "number":
    case "money":
      return 1;
    case "date":
      return new Date().toISOString().slice(0, 10);
    case "datetime":
      return new Date().toISOString();
    case "url":
      return "https://example.com/item";
    case "email":
      return "someone@example.com";
    case "yesno":
      return true;
    case "enum":
      return field.values?.[0] ?? "example";
    case "list":
      return ["example"];
    case "file":
    case "image":
    case "credential":
      return null;
    default:
      return "example";
  }
}

/** One item of each of its types, as a used App has: what pipelines wrote, the fields of mine, its first stage. */
async function addItems(db: PrismaConnection, appId: string, app: AppDefinition): Promise<void> {
  for (const [type, definition] of Object.entries(app.types)) {
    const value: Record<string, unknown> = {};
    const mine: Record<string, unknown> = {};
    for (const [name, field] of Object.entries(definition.fields)) {
      const sample = fieldSample(field);
      if (sample !== null) (field.mine || definition.mine ? mine : value)[name] = sample;
    }
    const sampled = value[definition.key] ?? mine[definition.key];
    const key = typeof sampled === "string" || typeof sampled === "number" ? String(sampled) : "example";
    await db.client.dataEntity.create({
      data: { appId, type, key, value: value as Prisma.InputJsonObject, mine: mine as Prisma.InputJsonObject, stage: definition.stages?.initial ?? null },
    });
  }
}

interface Installed {
  /** "Bills", or the file of a standalone pipeline. */
  example: string;
  pipelines: { name: string; versionId: string; definition: CompiledDefinition }[];
}

// M71-I1: every example, its App installed with the others, each pipeline run as a dry run on the generic steps: the data
// steps and the LLM steps real (with a stand-in model), what reaches outside a stand-in giving what its schema says
describe("every example runs as a dry run", () => {
  const catalog = defaultCatalog();
  const compiler = new PipelineCompiler(catalog);
  let db: PrismaConnection;
  let userId: string;
  let runner: PipelineRunner;
  const installed: Installed[] = [];

  const packages = Object.entries(exampleFiles()).map(([id, text]) => ({ id, documents: readAppPackage(text).documents }));
  const inApps = new Set(packages.flatMap((p) => p.documents.flatMap((d) => (d.key ? [`${d.key}.yaml`] : []))));
  const standalone = examplePipelineFiles().filter((file) => !inApps.has(file));

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    const model = new PlainModel();
    const router = new ModelRouter(() => Promise.resolve(null));
    const real: StepExecutor[] = [
      new DedupeStep(db.client),
      new FilterStep(),
      new SaveStep(db.client),
      new ReadStep(db.client),
      new HistoryStep(db.client),
      new MapStep(),
      new AlertStep(db.client),
      new ClassifyStep(model, router),
      new ScoreStep(model, router),
      new GenerateStep(model, router),
      new SummarizeStep(model, router),
      new ExtractStep(model, router),
    ];
    const own = new Set(real.map((e) => e.type));
    const standIns = catalog
      .list()
      .filter((step) => !own.has(step.type) && !step.type.startsWith("gate."))
      .map((step) => new StandIn(step.type, step.output));
    runner = new PipelineRunner(db.client, catalog, new ExecutorRegistry([...real, ...standIns]));

    // Every App first, so one App's uses of another's types find it.
    const apps: { id: string; app: AppDefinition; sources: string[] }[] = [];
    for (const { id, documents } of packages) {
      const source = documents[0].source;
      const app = readAppSource(source);
      const created = await db.client.app.create({ data: { userId, name: app.name } });
      const version = await db.client.appVersion.create({ data: { appId: created.appId, version: 1, definition: {}, source } });
      await db.client.app.update({ where: { appId: created.appId }, data: { currentVersionId: version.appVersionId } });
      await addItems(db, created.appId, app);
      apps.push({ id, app, sources: documents.slice(1).map((d) => d.source) });
    }
    for (const { id, app, sources } of apps) installed.push({ example: id, pipelines: await save(sources, app) });
    for (const file of standalone) installed.push({ example: file, pipelines: await save([exampleYaml(file)]) });
  });

  afterAll(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
    await db.close();
  });

  async function save(sources: string[], app?: AppDefinition) {
    const saved = [];
    for (const source of sources) {
      const versionId = await createVersion(db.client, userId, source, compiler, app ? { app } : {});
      const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
      const definition = version.definition as unknown as CompiledDefinition;
      // Its settings filled, as its checklist asks before the first run: a made-up value each.
      const settings = [...new Set([...JSON.stringify(definition).matchAll(/\{\{\s*setting\.([A-Za-z][A-Za-z0-9]*)/g)].map(([, name]) => name))];
      if (settings.length > 0) await bindSlots(db.client, versionId, {}, Object.fromEntries(settings.map((name) => [name, "example"])));
      saved.push({ name: definition.name, versionId, definition });
    }
    return saved;
  }

  /** A dry run of it, as Try does: with a real event when there is one, else an example. What went wrong, if anything. */
  async function dryRun(pipeline: Installed["pipelines"][number]): Promise<string[]> {
    const { pipelineId } = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.versionId } });
    const real = await realEvent(db.client, userId, pipelineId, tryEventWanted(pipeline.definition));
    const triggerData = exampleTriggerData(pipeline.definition.trigger, real);
    const runId = await runner.start(pipeline.versionId, { trigger: "dry-run", dryRun: true, ...(triggerData ? { triggerData } : {}) });
    const status = await runner.advance(runId);
    const failed = await db.client.step.findMany({ where: { runId, status: "FAILED" }, orderBy: { startedAt: "asc" } });
    const run = await db.client.run.findUniqueOrThrow({ where: { runId } });
    return [
      ...(status === "DONE" ? [] : [`${pipeline.name}: ${status}${run.summary ? ` (${run.summary})` : ""}`]),
      ...failed.map((s) => `${pipeline.name} › ${s.stepKey}${s.itemIndex === null ? "" : `[${s.itemIndex}]`}: ${s.error ?? "failed"}`),
    ];
  }

  it("has every example App and standalone pipeline", () => {
    expect(packages.length).toBeGreaterThanOrEqual(24);
    expect(standalone).toEqual(expect.arrayContaining(["email-follow-ups.yaml", "price-watch.yaml", "topic-upkeep.yaml"]));
  });

  /**
   * Started by flow.later with nothing scheduled for it yet, so Try has only the example's empty data and stops early, as
   * it does for you: only for this reason. Anything else that fails is a broken example.
   */
  const emptyEvent: Record<string, RegExp> = {
    // Only Countdown schedules it, with a trip's data: until then, no destination to look up.
    "Trips · Briefing": /query\.name expected string, received undefined/,
  };

  const examples = [...packages.map((p) => p.id), ...standalone];
  it.each(examples)("%s: each pipeline's dry run is DONE, no step failed", async (example) => {
    const { pipelines } = installed.find((i) => i.example === example)!;
    expect(pipelines.length).toBeGreaterThan(0);
    const problems: string[] = [];
    for (const pipeline of pipelines) {
      const found = await dryRun(pipeline);
      const expected = emptyEvent[pipeline.name];
      problems.push(...(expected && found.length > 0 && found.every((p) => expected.test(p)) ? [] : found));
    }
    expect(problems).toEqual([]);
  });

  it("the pipelines Try can't run with an example event are still there", () => {
    const names = installed.flatMap((i) => i.pipelines.map((p) => p.name));
    expect(names).toEqual(expect.arrayContaining(Object.keys(emptyEvent)));
  });
});
