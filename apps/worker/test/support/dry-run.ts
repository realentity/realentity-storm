import { createPrismaConnection, realEvent, type PrismaConnection } from "@realentity/storm-db";
import { emptyUsage, ModelRouter, type LlmClient, type LlmUsage, type StructuredRequest } from "@realentity/storm-llm";
import { appAcronym, readAppSource, type AppDefinition, type CompiledDefinition, type EntityField } from "@realentity/storm-shared";
import { defaultCatalog, exampleTriggerData, PipelineCompiler, tryEventWanted } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { z } from "zod";
import { PipelineRunner } from "../../src/runner/pipeline-runner";
import { ExecutorRegistry, type StepExecutor } from "../../src/runner/step-executor";
import { DedupeStep, FilterStep, SaveStep } from "../../src/steps/data-steps";
import { ReadStep } from "../../src/steps/entity-steps";
import { HistoryStep } from "../../src/steps/history-step";
import { ClassifyStep, ExtractStep, GenerateStep, ScoreStep, SummarizeStep } from "../../src/steps/llm-steps";
import { AlertStep, MapStep } from "../../src/steps/map-alert-steps";
import { bindSlots, createVersion } from "./test-steps";
import { createRow, keepTypes, typeIdOf } from "./type-ids";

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
  // A hash, as a file's sha256 is given (browser.mapForm's files).
  if (schema.pattern === "^[0-9a-f]{64}$") return "0".repeat(64);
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
    await createRow(db.client, {
      data: { appId, typeId: await typeIdOf(db.client, appId, type), key, value: value, mine: mine, stage: definition.stages?.initial ?? null },
    });
  }
}

export interface SavedPipeline {
  name: string;
  versionId: string;
  definition: CompiledDefinition;
}

/**
 * M71-I1, M67-I1: Apps and pipelines installed for the admin user, each pipeline run as a dry run on the generic steps:
 * the data steps and the LLM steps real (with a stand-in model), what reaches outside a stand-in giving what its schema
 * says.
 */
export class DryRuns {
  readonly catalog = defaultCatalog();
  readonly compiler = new PipelineCompiler(this.catalog);
  readonly db: PrismaConnection = createPrismaConnection();
  private runner!: PipelineRunner;
  private userId!: string;

  async start(): Promise<void> {
    this.userId = (await this.db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    const model = new PlainModel();
    const router = new ModelRouter(() => Promise.resolve(null));
    const db = this.db.client;
    const real: StepExecutor[] = [
      new DedupeStep(db),
      new FilterStep(),
      new SaveStep(db),
      new ReadStep(db),
      new HistoryStep(db),
      new MapStep(),
      new AlertStep(db),
      new ClassifyStep(model, router),
      new ScoreStep(model, router),
      new GenerateStep(model, router),
      new SummarizeStep(model, router),
      new ExtractStep(model, router),
    ];
    const own = new Set(real.map((e) => e.type));
    const standIns = this.catalog
      .list()
      .filter((step) => !own.has(step.type) && !step.type.startsWith("gate."))
      .map((step) => new StandIn(step.type, step.output));
    this.runner = new PipelineRunner(db, this.catalog, new ExecutorRegistry([...real, ...standIns]));
  }

  /** Everything installed so far gone: the next ones start from nothing. */
  async clear(): Promise<void> {
    await this.db.client.run.deleteMany();
    await this.db.client.pipeline.deleteMany();
    await this.db.client.app.deleteMany();
  }

  async stop(): Promise<void> {
    await this.clear();
    await this.db.close();
  }

  /** An App from its source, with one item of each of its types, as a used App has. */
  async installApp(source: string): Promise<AppDefinition> {
    const app = readAppSource(source);
    const created = await this.db.client.app.create({ data: { userId: this.userId, name: app.title, acronym: appAcronym(app) } });
    const version = await this.db.client.appVersion.create({ data: { appId: created.appId, version: 1, definition: {}, source } });
    await this.db.client.app.update({ where: { appId: created.appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(this.db.client, created.appId);
    await addItems(this.db, created.appId, app);
    return app;
  }

  /** Pipelines saved (against their App), their settings filled as the checklist asks before the first run. */
  async save(sources: string[], app?: AppDefinition): Promise<SavedPipeline[]> {
    const saved = [];
    for (const source of sources) {
      const versionId = await createVersion(this.db.client, this.userId, app ? inApp(source, app) : source, this.compiler, app ? { app } : {});
      const version = await this.db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
      const definition = version.definition as unknown as CompiledDefinition;
      // A made-up value each.
      const settings = [...new Set([...JSON.stringify(definition).matchAll(/\{\{\s*setting\.([A-Za-z][A-Za-z0-9_]*)/g)].map(([, name]) => name))];
      if (settings.length > 0) await bindSlots(this.db.client, versionId, {}, Object.fromEntries(settings.map((name) => [name, "example"])));
      saved.push({ name: definition.title, versionId, definition });
    }
    return saved;
  }

  /** A dry run of it, as Try does: with a real event when there is one, else an example. What went wrong, if anything. */
  async dryRun(pipeline: SavedPipeline): Promise<string[]> {
    const db = this.db.client;
    const { pipelineId } = await db.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: pipeline.versionId } });
    const real = await realEvent(db, this.userId, pipelineId, tryEventWanted(pipeline.definition));
    const triggerData = exampleTriggerData(pipeline.definition.trigger, real);
    const runId = await this.runner.start(pipeline.versionId, { trigger: "dry-run", dryRun: true, ...(triggerData ? { triggerData } : {}) });
    const status = await this.runner.advance(runId);
    const failed = await db.step.findMany({ where: { runId, status: "FAILED" }, orderBy: { startedAt: "asc" } });
    const run = await db.run.findUniqueOrThrow({ where: { runId } });
    return [
      ...(status === "DONE" ? [] : [`${pipeline.name}: ${status}${run.summary ? ` (${run.summary})` : ""}`]),
      ...failed.map((s) => `${pipeline.name} › ${s.stepKey}${s.itemIndex === null ? "" : `[${s.itemIndex}]`}: ${s.error ?? "failed"}`),
    ];
  }
}

/**
 * Started by flow.later with nothing scheduled for it yet, so Try has only the example's empty data and stops early, as
 * it does for you: only for this reason. Anything else that fails is a broken pipeline.
 */
export const EMPTY_EVENT: Record<string, RegExp> = {
  // By acronym (M74-T2c3: titles may repeat). Only Countdown schedules it, with a trip's data: until then, no
  // destination to look up.
  trip_briefing: /query\.name expected string, received undefined/,
  // M59-T5c: a new Candidate's Invite button; with none (Applications' dry run saves nothing), no address to write to.
  invite_candidate: /to Invalid email address \(from \{\{trigger\.item\.email\}\}\)/,
};

/** A value read from the empty data of a flow.later event: the reason EMPTY_EVENT gives for any pipeline it starts. */
const LATER_EMPTY = /received undefined \(from \{\{trigger\.data\./;

/** What its dry runs found wrong, but for a pipeline that stops early only for the reason EMPTY_EVENT gives. */
export async function problemsOf(runs: DryRuns, pipelines: SavedPipeline[]): Promise<string[]> {
  const problems: string[] = [];
  for (const pipeline of pipelines) {
    const found = await runs.dryRun(pipeline);
    const acronym = pipeline.definition.acronym;
    // M73-T8: any pipeline started by flow.later stops so on a value its event's data doesn't have yet, whatever its name.
    const later = typeof pipeline.definition.trigger === "object" && "on" in pipeline.definition.trigger && pipeline.definition.trigger.on === "flow.later";
    const expected = (acronym ? EMPTY_EVENT[acronym] : undefined) ?? (later ? LATER_EMPTY : undefined);
    problems.push(...(expected && found.length > 0 && found.every((p) => expected.test(p)) ? [] : found));
  }
  return problems;
}

/** M74-T2c1: a pipeline's text that names its App by title (a recording from before), naming it by its acronym. */
function inApp(source: string, app: AppDefinition): string {
  const line = `app: ${app.title}`;
  return source
    .split("\n")
    .map((l) => (l.trimEnd() === line ? `app: ${appAcronym(app)}` : l))
    .join("\n");
}
