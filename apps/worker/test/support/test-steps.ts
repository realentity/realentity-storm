import {
  acronymFromTitle,
  freeAcronym,
  namedCollections,
  namedDocuments,
  namedPipelines,
  namedRecipes,
  namedTopics,
  namedTypes,
  readPipelineRef,
  systemAppDefinition,
  systemAppOfAcronym,
} from "@realentity/storm-shared";
import { apps as appResources, type Prisma, type PrismaClient } from "@realentity/storm-db";
import { defaultCatalog, PipelineCompiler, type CompileContext, type StepDefinition } from "@realentity/storm-steps";
import { z } from "zod";
import { type StepExecutor } from "../../src/runner/step-executor";
import { heldTypes } from "./type-ids";

/** Stand-ins for later milestones' steps: a data source and two side-effect steps. */
export const TEST_STEPS: StepDefinition[] = [
  {
    type: "test.search",
    description: "returns jobs",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ query: z.string() }),
    output: z.object({ items: z.array(z.object({ title: z.string(), applyUrl: z.string(), recruiter: z.string() })) }),
  },
  {
    type: "test.note",
    description: "writes a note (stands in for an LLM step)",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ text: z.string() }),
    output: z.object({ text: z.string() }),
  },
  {
    type: "test.send",
    description: "sends a message",
    sideEffect: true,
    saasSafe: true,
    targets: { to: "recipient" },
    input: z.object({ to: z.string(), body: z.string() }),
    output: z.object({ messageId: z.string() }),
  },
  {
    type: "test.submit",
    description: "submits a form",
    sideEffect: true,
    saasSafe: false,
    targets: { url: "domain" },
    input: z.object({ url: z.string(), letter: z.string() }),
    output: z.object({ confirmation: z.string() }),
  },
];

export const JOBS = [
  { title: "Senior .NET", applyUrl: "https://jobs.example.org/a", recruiter: "ana@acme.test" },
  { title: "Lead .NET", applyUrl: "https://careers.other.test/b", recruiter: "bob@other.test" },
];

export const catalog = defaultCatalog().with(...TEST_STEPS);
export const compiler = new PipelineCompiler(catalog);

/** Executors that count calls, so tests can prove nothing ran twice (or at all). */
export class Counting implements StepExecutor {
  calls: Record<string, unknown>[] = [];
  failuresLeft = 0;
  constructor(
    readonly type: string,
    private readonly produce: (input: Record<string, unknown>) => unknown,
  ) {}
  async execute(input: Record<string, unknown>): Promise<unknown> {
    this.calls.push(input);
    if (this.failuresLeft > 0) {
      this.failuresLeft--;
      throw new Error(`${this.type} failed on purpose`);
    }
    return this.produce(input);
  }
}

/** M77-T3c2: the App a test's pipelines of no App of their own go into: one per user, keeping nothing. */
export function testsApp(prisma: PrismaClient, userId: string): Promise<{ appId: string; acronym: string }> {
  return appRow(prisma, userId, "tests", "Tests");
}

/** The user's App of that acronym; made as a small App is saved (one version, its title and acronym) when missing. */
async function appRow(prisma: PrismaClient, userId: string, acronym: string, title: string): Promise<{ appId: string; acronym: string }> {
  const found = await prisma.app.findFirst({ where: { userId, acronym }, select: { appId: true, acronym: true } });
  if (found) return found;
  const app = await prisma.app.create({ data: { userId, name: title, acronym }, select: { appId: true, acronym: true } });
  const definition = { title, acronym, icon: "list", pages: [], types: {} };
  const version = await prisma.appVersion.create({
    data: { appId: app.appId, version: 1, definition, source: `title: ${title}\nacronym: ${acronym}\n`, refs: { pipelines: {} } },
  });
  await prisma.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
  return app;
}

/** Compiles a pipeline and stores it as version 1 of a new pipeline. Returns the pipelineVersionId. */
export async function createVersion(prisma: PrismaClient, userId: string, source: string, using = compiler, context: CompileContext = {}): Promise<string> {
  // M77-T2: one of Storm's own Apps (`app: topics`), as the api's save takes it: its definition, its row made if missing.
  const namedApp = /^app:\s*["']?(\w+)["']?\s*$/m.exec(source)?.[1];
  const system = !context.app && namedApp ? systemAppOfAcronym(namedApp) : null;
  if (system) {
    await appResources.system(prisma, { userId }, system);
    context = { ...context, app: systemAppDefinition(system) };
  }
  const result = using.compileText(source, context);
  if (!result.ok) throw new Error(result.errors.map((e) => `${e.path}: ${e.message}`).join("\n"));
  // M74-T2c1: its title as written; its acronym as its text asks, else made from its title, free among the user's.
  const name = result.definition.title;
  const taken = new Set((await prisma.pipeline.findMany({ where: { userId }, select: { acronym: true } })).map((p) => p.acronym));
  // A test saves the same example more than once: as asked when free, else the next free one.
  const acronym = freeAcronym(result.definition.acronym ?? acronymFromTitle(name) ?? "pipeline", taken);
  result.definition.acronym = acronym;
  // M77-T3c2: every pipeline is in an App: one whose text names none goes into the user's Tests App (made if missing),
  // where those name each other bare.
  if (!result.definition.app) result.definition.app = (await testsApp(prisma, userId)).acronym;
  // One compiled against an App the test hands in (`context.app`) and hasn't saved: that App's row, made.
  else if (context.app) await appRow(prisma, userId, result.definition.app, context.app.title);
  // M74-T2c2: what it names, by id, as a save binds it: its App by acronym; a pipeline by acronym, its App's
  // (`app/pipeline`: that App's).
  const apps = await prisma.app.findMany({ where: { userId }, select: { appId: true, acronym: true } });
  const appId = apps.find((a) => a.acronym === result.definition.app)?.appId;
  if (!appId) throw new Error(`There is no App "${result.definition.app}"`);
  const saved = await prisma.pipeline.findMany({ where: { userId }, select: { pipelineId: true, acronym: true, appId: true } });
  const named = (text: string) => {
    const ref = readPipelineRef(text);
    if (!ref) return undefined;
    const inApp = (id: string) => saved.find((p) => p.appId === id && p.acronym === ref.acronym)?.pipelineId;
    if (ref.app !== null) {
      const other = apps.find((a) => a.acronym === ref.app)?.appId;
      return other ? inApp(other) : undefined;
    }
    return inApp(appId);
  };
  const pipelines = Object.fromEntries(namedPipelines(result.definition).flatMap((text) => (named(text) ? [[text, named(text)!]] : [])));
  // M74-T5c: the App's types it names, by id, with their fields' and states'.
  const types = await heldTypes(prisma, appId, namedTypes(result.definition));
  // M74-T6a2: the topics it names, by id.
  const acronyms = namedTopics(result.definition).map((n) => n.acronym);
  const topics = acronyms.length > 0 ? await prisma.topic.findMany({ where: { userId, acronym: { in: acronyms } }, select: { topicId: true, acronym: true } }) : [];
  // M74-T6b2: the stored documents it names, by id.
  const documentAcronyms = namedDocuments(result.definition).map((n) => n.acronym);
  const documents =
    documentAcronyms.length > 0
      ? await prisma.document.findMany({ where: { userId, acronym: { in: documentAcronyms } }, select: { documentId: true, acronym: true } })
      : [];
  // M74-T6c2: the site recipes it reads with, by id.
  const recipeAcronyms = namedRecipes(result.definition).map((n) => n.acronym);
  const recipes =
    recipeAcronyms.length > 0
      ? await prisma.recipe.findMany({ where: { userId, acronym: { in: recipeAcronyms } }, select: { recipeId: true, acronym: true } })
      : [];
  // M74-T6d2: the collections it names that are there, by id (one not made yet is held by none).
  const collectionAcronyms = namedCollections(result.definition).map((n) => n.acronym);
  const collections =
    collectionAcronyms.length > 0
      ? await prisma.collection.findMany({ where: { userId, acronym: { in: collectionAcronyms } }, select: { collectionId: true, acronym: true } })
      : [];
  result.definition.refs = {
    appId,
    pipelines,
    ...(Object.keys(types).length > 0 ? { types } : {}),
    ...(topics.length > 0 ? { topics: Object.fromEntries(topics.map((t) => [t.acronym, t.topicId])) } : {}),
    ...(documents.length > 0 ? { documents: Object.fromEntries(documents.map((d) => [d.acronym, d.documentId])) } : {}),
    ...(recipes.length > 0 ? { recipes: Object.fromEntries(recipes.map((r) => [r.acronym, r.recipeId])) } : {}),
    ...(collections.length > 0 ? { collections: Object.fromEntries(collections.map((c) => [c.acronym, c.collectionId])) } : {}),
  };
  const pipeline = await prisma.pipeline.create({ data: { userId, name, acronym, appId } });
  const v = await prisma.pipelineVersion.create({
    data: {
      pipelineId: pipeline.pipelineId,
      version: 1,
      definition: result.definition as unknown as Prisma.InputJsonValue,
      policy: result.policy as unknown as Prisma.InputJsonValue,
      savedAt: new Date(),
    },
  });
  await prisma.pipeline.update({ where: { pipelineId: pipeline.pipelineId }, data: { currentVersionId: v.pipelineVersionId } });
  return v.pipelineVersionId;
}

/**
 * M50: a saved version's pipeline's slots filled (what the pipeline's page does): a credential by id, or `settings`'
 * text.
 */
export async function bindSlots(prisma: PrismaClient, versionId: string, slots: Record<string, string>, settings: Record<string, string> = {}): Promise<void> {
  const { pipelineId } = await prisma.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: versionId } });
  const fill = { ...Object.fromEntries(Object.entries(slots).map(([slot, credentialId]) => [slot, { credentialId, text: null }])), ...Object.fromEntries(Object.entries(settings).map(([slot, text]) => [slot, { credentialId: null, text }])) };
  for (const [slot, data] of Object.entries(fill)) {
    await prisma.binding.upsert({ where: { pipelineId_slot: { pipelineId, slot } }, create: { pipelineId, slot, ...data }, update: data });
  }
}
