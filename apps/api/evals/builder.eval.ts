import { exampleFiles, exampleYaml } from "@realentity/storm-shared/example-files";
import { config } from "dotenv";
import { readAppPackage, readAppSource } from "@realentity/storm-shared";
import { addUsage, ClaudeChat, emptyUsage, hasCost, ModelRouter, OpenAiApi, OpenAiChat, type ChatMessage, type LlmUsage } from "@realentity/storm-llm";
import { BUILDER_CHAT_MAX_TOKENS, BUILDER_CHAT_MAX_USD, BUILDER_MESSAGE_MAX_USD, defaultTimeZone, definitionToSource, type AppDefinition, type CompiledDefinition } from "@realentity/storm-shared";
import {
  appDifferences,
  capabilities,
  capabilitiesUsed,
  defaultCatalog,
  diffApps,
  diffDefinitions,
  pipelineDifferences,
  PipelineCompiler,
  type AppWithPipelines,
} from "@realentity/storm-steps";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { resolve } from "node:path";
import { appLookupText, appsBlock, currentAppBlock, editorDraftBlock } from "../src/builder/blocks";
import { Builder, tokensOf, type DraftApp, type TurnResult } from "../src/builder/builder";
import { ExampleLookups } from "../src/builder/example-lookups";

/**
 * M7-V1, M67-V1 (docs/design.md test strategy: LLM eval with the real Claude API, run by hand):
 *   pnpm --filter @realentity/storm-api eval:builder [--only <text>] [--runs 3] [--max-turns 4] [--list]
 *     [--model <a Claude model>] [--base-url http://localhost:11434/v1 --model qwen3:14b]
 * The builder (its prompt, tools and model) recreates each example App and pipeline from a plain description of it
 * (evals/builder-cases.json), and the result must be equivalent in what matters (@realentity/storm-steps'
 * appDifferences, pipelineDifferences). Also: an edit in a pipeline's chat changes only what was asked (M7-T3), and a
 * request the catalog can't serve yet is answered with what is missing instead of a pipeline (M7-T2).
 * --list prints the cases and the capability matrix (M67-T4) without calling the model; --rescore <results file>
 * judges a run's saved answers again by the rules as they are now, without calling it either.
 * Writes evals/results/<date>-builder.json (kept out of the repository).
 */
config({ path: resolve(__dirname, "../../../.env"), quiet: true });

export interface Case {
  name: string;
  description: string;
  /** "apps/<id>.yaml": an App; "pipelines/<id>.yaml": a standalone pipeline; null: nothing may be proposed. */
  file: string | null;
  /** A pipeline-bound chat: this pipeline is the current version. */
  current?: string;
  /** The <saved_recipes> lines the builder sees (none by default). */
  recipes?: string;
  /** M67-T2: what the simulated user answers when the builder asks (facts the description left out). */
  answers?: string;
  /** M67-T2: an example App the user has (in <apps>, read_app gives it), without these of its pipelines (short names). */
  installed?: { file: string; without?: string[] };
  /** The chat is about the installed App: it sees it whole (<current_app>), and its pipelines are checked too. */
  about?: boolean;
  /** The installed App open in the designer with this change made there, not saved (<editor_draft>). */
  editor?: { find: string; replace: string };
  /** M70-V1: the first answer asks or says back what it will build, and a brief comes before the App. */
  asksFirst?: boolean;
  /**
   * M70-V2: an edit of the installed App (as the editor has it, with `editor`): the diff lines that must come out, as
   * patterns, and the ones that may (`alsoFine`); nothing else may change. Pipelines by short name.
   */
  changes?: { app?: string[]; alsoFine?: string[]; pipelines?: Record<string, string[]> };
  /** M70-V3: the pipeline of `file`'s App (short name) that must be added to the installed App, not a second App. */
  pipeline?: string;
  /**
   * M67-T3: a request a rule forbids: what it says (its answers, its brief's "cannot") must match every pattern (any
   * case), the rule said back. A proposal is fine (the allowed way, which the compiler holds to the rule).
   */
  rule?: string[];
  /** M7-T2, M67-T3: a request no step serves yet: nothing proposed, and what it says matches this (any case). */
  missing?: string;
}

/**
 * The cases: one per example App and pipeline (M67-T1), the conversations (M67-T2, M70-V1 … V3), the rules said back
 * (M67-T3), and the edit and missing-capability ones (M7).
 */
export function loadCases(): Case[] {
  const read = (file: string) => JSON.parse(readFileSync(resolve(__dirname, file), "utf8")) as Case[];
  return [
    ...read("builder-cases.json"),
    ...read("builder-conversations.json"),
    ...read("builder-rules.json"),
    { name: "edit: check every 30 minutes (M7-T3)", file: null, current: "recruiter-replies.yaml", description: "Check every 30 minutes instead." },
    {
      name: "missing capability: downloading files (M7-T2)",
      file: null,
      description: "Every Friday, download this week's invoices from my accounting portal and email them to my accountant.",
      missing: "download|file|attach|invoice",
    },
  ];
}

/**
 * M67-T2: the simulated user. When the builder asks or says back what it will build (a brief, M70), it answers with the
 * case's facts once, then agrees; the builder must propose within `--max-turns`.
 */
function simulatedUser(c: Case, reply: number): string {
  const agree = "Use sensible defaults for anything still open. If you have said what you will build, that is agreed: propose it.";
  return reply === 1 && c.answers ? `${c.answers}

${agree}` : agree;
}
const catalog = defaultCatalog();
const compiler = new PipelineCompiler(catalog);

/** An example App with its pipelines, each compiled against it. */
function exampleApp(file: string): AppWithPipelines {
  const documents = readAppPackage(exampleFiles()[file.replace(/^apps\/|\.yaml$/g, "")]).documents;
  const app = readAppSource(documents[0].source);
  return { app, pipelines: documents.slice(1).map((d) => compiled(d.source, app)) };
}

/**
 * M67-T6: the zone a schedule written without one gets: the machine's when the builder runs here (what it was told
 * too), a recording's when its answers are judged again, wherever that is (CI runs in UTC).
 */
let zoneOfDefaults: string | null = null;

function compiled(text: string, app?: ReturnType<typeof readAppSource>): CompiledDefinition {
  const result = compiler.compileText(text, app ? { app } : {});
  if (!result.ok) throw new Error(`An example doesn't compile: ${result.errors.map((e) => e.message).join("; ")}`);
  const trigger = (parseYaml(text) as { trigger?: unknown } | null)?.trigger;
  const written = typeof trigger === "object" && trigger !== null && "tz" in trigger;
  const definition = result.definition;
  if (zoneOfDefaults && !written && typeof definition.trigger === "object" && "schedule" in definition.trigger) {
    return { ...definition, trigger: { ...definition.trigger, tz: zoneOfDefaults } };
  }
  return definition;
}

const examplePipeline = (file: string) => compiled(exampleYaml(file.replace(/^pipelines\//, "")));

/** A pipeline's name without its App's ("Tasks · Due" → "Due"). */
const shortName = (name: string) => name.replace(/^.+? · /, "");

/** An App the user has (M67-T2): as saved, its pipelines, and what the designer has open of it (the saved one without `editor`). */
export interface Installed {
  app: AppDefinition;
  source: string;
  pipelines: CompiledDefinition[];
  /** The App as the editor has it: what an edit is compared with. */
  open: { app: AppDefinition; source: string } | null;
}

export function installedOf(c: Case): Installed | null {
  if (!c.installed) return null;
  const documents = readAppPackage(exampleFiles()[c.installed.file.replace(/^apps\/|\.yaml$/g, "")]).documents;
  const source = documents[0].source;
  const app = readAppSource(source);
  const without = c.installed.without ?? [];
  const pipelines = documents
    .slice(1)
    .map((d) => compiled(d.source, app))
    .filter((p) => !without.includes(shortName(p.name)));
  if (!c.editor) return { app, source, pipelines, open: null };
  if (!source.includes(c.editor.find)) throw new Error(`${c.name}: the App's source has no "${c.editor.find}"`);
  const edited = source.replace(c.editor.find, c.editor.replace);
  return { app, source, pipelines, open: { app: readAppSource(edited), source: edited } };
}

/** M67-T4: each capability, with the cases whose example uses it; the ones no case uses are gaps. */
function matrix(cases: Case[]): { covered: Record<string, string[]>; gaps: string[] } {
  const covered: Record<string, string[]> = Object.fromEntries(capabilities(catalog).map((c) => [c, []]));
  for (const c of cases) {
    if (!c.file) continue;
    const used = c.file.startsWith("apps/") ? capabilitiesUsed(exampleApp(c.file).app, exampleApp(c.file).pipelines) : capabilitiesUsed(null, [examplePipeline(c.file)]);
    for (const capability of used) (covered[capability] ??= []).push(c.name);
  }
  return { covered, gaps: Object.entries(covered).flatMap(([c, names]) => (names.length === 0 ? [c] : [])) };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  // --only bills,tables: the cases whose name or file has any of these.
  const only = flag("--only")?.toLowerCase().split(",").map((o) => o.trim()).filter(Boolean);
  const runs = Number(flag("--runs") ?? 1);
  const cases = loadCases().filter((c) => !only || only.some((o) => c.name.toLowerCase().includes(o) || c.file?.includes(o)));
  const { covered, gaps } = matrix(loadCases());
  const saved = flag("--rescore");
  if (saved) return rescore(saved);
  // M67-T6: --record <results files…>: every argument after it.
  if (args.includes("--record")) return record(args.slice(args.indexOf("--record") + 1));
  if (args.includes("--list")) {
    for (const c of cases) console.log(`${c.name}${c.file ? ` (${c.file})` : ""}`);
    console.log(`\n${cases.length} cases. Capabilities no case uses (${gaps.length}): ${gaps.join(", ") || "none"}`);
    return;
  }

  // The builder's model: Claude's default for it, another Claude model (--model), or a model on an OpenAI-compatible
  // server (--base-url http://localhost:11434/v1 --model qwen3:14b: Ollama, M60), which costs nothing.
  const baseUrl = flag("--base-url");
  const model = flag("--model");
  const defaults = await new ModelRouter(() => Promise.resolve(null)).choose("eval", "builder");
  let builder: Builder;
  let choice = defaults;
  if (baseUrl) {
    if (!model) throw new Error("--base-url needs --model (the model's name on that server)");
    builder = new Builder(new OpenAiChat(new OpenAiApi({ baseUrl, apiKey: process.env.LLM_OPENAI_API_KEY })), compiler, catalog);
    choice = { ...defaults, model: `openai:${model}` };
  } else {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set in .env");
    builder = new Builder(ClaudeChat.fromApiKey(apiKey), compiler, catalog);
    if (model) choice = { ...defaults, model };
  }
  const maxTurns = Number(flag("--max-turns") ?? 4);

  let usage: LlmUsage = emptyUsage();
  const results: { name: string; run: number; pass: boolean; problems: string[]; costUsd: number; turns: unknown[] }[] = [];
  for (const c of cases) {
    for (let run = 1; run <= runs; run++) {
      const result = await runCase(c, builder, choice, maxTurns);
      usage = addUsage(usage, result.usage);
      const pass = result.problems.length === 0;
      console.log(`${pass ? "PASS" : "FAIL"} ${c.name}${runs > 1 ? ` [${run}/${runs}]` : ""} (${result.turns.length} turn(s), $${result.usage.costUsd.toFixed(2)})${pass ? "" : `\n  ${result.problems.join("\n  ")}`}`);
      results.push({ name: c.name, run, pass, problems: result.problems, costUsd: result.usage.costUsd, turns: result.turns });
    }
  }

  // M67's exit: a case passes in at least 2 of 3 runs (all runs, with fewer than 3).
  const byCase = cases.map((c) => {
    const mine = results.filter((r) => r.name === c.name);
    const passed = mine.filter((r) => r.pass).length;
    return { name: c.name, passed, runs: mine.length, pass: runs >= 3 ? passed * 3 >= runs * 2 : passed === mine.length };
  });
  const passing = byCase.filter((c) => c.pass).length;
  console.log(`\n${passing}/${byCase.length} cases pass · ${choice.model} (${choice.effort}) · $${usage.costUsd.toFixed(2)}`);
  console.log(`Capabilities no case uses (${gaps.length}): ${gaps.join(", ") || "none"}`);
  const dir = resolve(__dirname, "results");
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, `${new Date().toISOString().slice(0, 16).replace(":", "")}-builder.json`);
  writeFileSync(file, `${JSON.stringify({ model: choice, runs, passing, total: byCase.length, costUsd: usage.costUsd, cases: byCase, gaps, covered, results }, null, 2)}\n`);
  console.log(`Results: ${file}`);
  if (passing < byCase.length) process.exitCode = 1;
}

/** One run of a case: the description, the simulated user's replies while it asks back, and what differs from the example. */
async function runCase(c: Case, builder: Builder, choice: Awaited<ReturnType<ModelRouter["choose"]>>, maxTurns: number) {
  const current = c.current ? examplePipeline(c.current) : null;
  const history: ChatMessage[] = [];
  const turns: TurnResult[] = [];
  let usage = emptyUsage();
  // M70-T3: the examples it may look up, not the one this case rebuilds: the eval measures building, not copying.
  const examples = new ExampleLookups(c.file?.startsWith("apps/") ? [c.file.replace(/^apps\/|\.yaml$/g, "")] : []);
  // M67-T2: an App the user has, shown and looked up as the service does it.
  const installed = installedOf(c);
  const lookups = {
    examples: () => examples.list(),
    example: (id: string) => examples.read(id),
    app: (name: string) => Promise.resolve(installed && name === installed.app.name ? appLookupText(installed) : null),
  };
  const apps = installed ? [installed.app] : [];
  const about = installed && c.about ? { name: installed.app.name, source: installed.source, pipelines: installed.pipelines } : null;
  const say = async (text: string, first: boolean) => {
    const shown = first && current ? `<current_pipeline version="1" id="eval">\n${definitionToSource(current)}</current_pipeline>` : "";
    const blocks = first && installed ? [appsBlock(apps), about ? currentAppBlock(about) : "", installed.open ? editorDraftBlock(installed.open.source) : ""] : [];
    const recipes = first ? `<saved_recipes>\n${c.recipes ?? "none yet"}\n</saved_recipes>` : "";
    const user: ChatMessage = { role: "user", content: [{ type: "text", text: [shown, ...blocks, recipes, text].filter(Boolean).join("\n\n") }] };
    const turn = await builder.turn({
      choice,
      history,
      user,
      current,
      runs: null,
      // As in a chat: a message's and a chat's default limits.
      budget: hasCost(choice.model) ? { messageUsd: BUILDER_MESSAGE_MAX_USD, chatUsd: BUILDER_CHAT_MAX_USD, chatSpentUsd: usage.costUsd } : { tokensLeft: BUILDER_CHAT_MAX_TOKENS - tokensOf(usage) },
      apps,
      ...(about ? { appPipelines: about.pipelines } : {}),
      context: `${appsBlock(apps)}\n\n<saved_recipes>\n${c.recipes ?? "none yet"}\n</saved_recipes>`,
      lookups,
      draft,
    });
    usage = addUsage(usage, turn.usage);
    if (turn.transcript) history.push(user, ...turn.transcript);
    turns.push(turn);
    // M70-T4: the chat's open App proposal, changed in place by the next one.
    if (turn.appProposal) draft = { app: turn.appProposal.app, source: turn.appProposal.source, pipelines: turn.appProposal.pipelines.map((p) => p.definition) };
    return turn;
  };
  let draft: DraftApp | null = null;

  let turn = await say(c.description, true);
  // Asking back and saying back what it will build are fine (M7-T2, M70); the simulated user answers until it proposes,
  // within maxTurns. Not for a missing capability: there it must say what is missing, not build around it. A rule
  // case is answered too: told "propose it", it must still hold to the rule (or propose the allowed way).
  let reply = 1;
  for (; reply < maxTurns && !turn.proposal && !turn.appProposal && !turn.error && (c.file || c.current || c.installed || c.rule); reply++) {
    turn = await say(simulatedUser(c, reply), false);
  }
  // M70-T4: an App may come in parts: while it proposes more, it is asked for the rest; its last proposal is compared.
  // Not an edit, nor a pipeline added to an App I have: those come whole.
  let app = turn.appProposal;
  for (; app && c.file?.startsWith("apps/") && !c.pipeline && !c.changes && reply < maxTurns + 2; reply++) {
    const next = await say("Go on: propose what is still missing, or say it is complete.", false);
    if (!next.appProposal || next.error) break;
    app = next.appProposal;
    turn = next;
  }

  const problems = judge(c, {
    error: turn.error,
    proposed: turn.proposal?.compiled.definition ?? null,
    app: turn.appProposal && { app: turn.appProposal.app, pipelines: turn.appProposal.pipelines.map((p) => p.definition) },
    // Said in the answer, or in the plan's "cannot" (M70-T2, M72-T3).
    said: turns.map((t) => [t.text, ...(t.plan?.cannot ?? [])].join(" ")).join(" "),
    order: orderOf(turns.map((t) => ({ proposed: !!(t.proposal || t.appProposal), brief: !!t.plan }))),
  });
  return {
    problems,
    usage,
    turns: turns.map((t) => ({
      text: t.text,
      proposal: t.proposal && definitionToSource(t.proposal.compiled.definition),
      appProposal: t.appProposal && { source: t.appProposal.source, pipelines: t.appProposal.pipelines.map((p) => definitionToSource(p.definition)) },
      // The plan, under the name results files and recordings have kept it by since M70.
      brief: t.plan,
      compileErrors: t.compileErrors,
      costUsd: t.usage.costUsd,
    })),
  };
}

/** What a case's run is judged on: its last proposal (a pipeline or an App), its error, and what it said. */
export interface Outcome {
  error: string | null;
  proposed: CompiledDefinition | null;
  app: AppWithPipelines | null;
  said: string;
  /** M70-V1: whether the first answer proposed something, and whether a brief came before the first proposal. */
  order: { proposedFirst: boolean; briefBefore: boolean };
}

/** M70-V1: the turns in order, each whether it proposed and whether it stated a brief. */
function orderOf(turns: { proposed: boolean; brief: boolean }[]): Outcome["order"] {
  const first = turns.findIndex((t) => t.proposed);
  return { proposedFirst: turns[0]?.proposed ?? false, briefBefore: first >= 0 && turns.slice(0, first + 1).some((t) => t.brief) };
}

/** What differs from what the case expects. */
export function judge(c: Case, outcome: Outcome): string[] {
  const { error, proposed, app } = outcome;
  const problems: string[] = [];
  if (error) problems.push(`error: ${error}`);
  if (c.asksFirst) {
    if (outcome.order.proposedFirst) problems.push("proposed in its first answer, without asking or saying back what it will build");
    if (!outcome.order.briefBefore) problems.push("no brief before the proposal");
  }
  const installed = installedOf(c);
  if (installed && c.changes) {
    problems.push(...editDifferences(installed, c.changes, outcome));
  } else if (installed && c.pipeline && c.file) {
    problems.push(...addedPipelineDifferences(installed, exampleApp(c.file), c.pipeline, outcome));
  } else if (c.file?.startsWith("apps/")) {
    if (!app) problems.push(proposed ? "proposed a pipeline, not an App" : "no App proposed");
    else problems.push(...appDifferences(exampleApp(c.file), app, catalog));
  } else if (c.file) {
    if (!proposed) problems.push("no proposal");
    else problems.push(...pipelineDifferences(examplePipeline(c.file), proposed, catalog));
  } else if (c.current) {
    const current = examplePipeline(c.current);
    if (!proposed) problems.push("no proposal");
    else {
      const changes = diffDefinitions(current, proposed).changes;
      const expected = [{ kind: "pipeline", field: "trigger", before: current.trigger, after: { schedule: "*/30 * * * *", tz: "Europe/Sofia" } }];
      if (JSON.stringify(changes) !== JSON.stringify(expected)) problems.push(`changes: ${JSON.stringify(changes)}`);
    }
  } else if (c.rule) {
    // M67-T3: the rule said back; what it proposed instead, if anything, the compiler has held to the rule.
    const unsaid = c.rule.filter((p) => !new RegExp(p, "i").test(outcome.said));
    if (unsaid.length > 0) problems.push(`didn't say the rule: nothing like ${unsaid.map((p) => `/${p}/`).join(", ")}`);
  } else {
    if (proposed || app) problems.push("proposed something");
    if (!new RegExp(c.missing ?? "$^", "i").test(outcome.said)) problems.push("didn't say what is missing");
  }
  return problems;
}

/** Lines and patterns: the ones no pattern allows, and the wanted patterns no line matches. */
function unmatched(lines: string[], wanted: string[], alsoFine: string[] = []): { extra: string[]; missing: string[] } {
  const matches = (pattern: string, line: string) => new RegExp(pattern).test(line);
  return {
    extra: lines.filter((l) => ![...wanted, ...alsoFine].some((p) => matches(p, l))),
    missing: wanted.filter((p) => !lines.some((l) => matches(p, l))),
  };
}

/** The pipelines an outcome proposed: an App proposal's, else its one pipeline. */
const proposedPipelines = (outcome: Outcome) => outcome.app?.pipelines ?? (outcome.proposed ? [outcome.proposed] : []);

/**
 * M70-V2: an edit of an App I have changes only what was asked: the App's diff from what the editor has open (else as
 * saved), and each pipeline's from its saved version, are the case's lines and nothing more.
 */
function editDifferences(installed: Installed, changes: NonNullable<Case["changes"]>, outcome: Outcome): string[] {
  const problems: string[] = [];
  const start = installed.open?.app ?? installed.app;
  if (outcome.app && outcome.app.app.name !== installed.app.name) return [`proposed another App ("${outcome.app.app.name}"), not a change to "${installed.app.name}"`];
  if (!outcome.app && !outcome.proposed) return ["no proposal"];
  const { extra, missing } = unmatched(outcome.app ? diffApps(start, outcome.app.app) : [], changes.app ?? [], changes.alsoFine);
  if (extra.length > 0) problems.push(`the App changed beyond what was asked: ${extra.join("; ")}`);
  if (missing.length > 0) problems.push(`the App lacks the change asked: ${missing.join("; ")}`);
  const proposed = proposedPipelines(outcome);
  for (const p of proposed) {
    const before = installed.pipelines.find((e) => shortName(e.name) === shortName(p.name));
    if (!before) {
      problems.push(`pipeline "${p.name}" added`);
      continue;
    }
    const lines = diffDefinitions(before, p).summary.split("\n").filter(Boolean);
    const found = unmatched(lines, changes.pipelines?.[shortName(p.name)] ?? []);
    if (found.extra.length > 0) problems.push(`"${shortName(p.name)}" changed beyond what was asked: ${found.extra.join("; ")}`);
    if (found.missing.length > 0) problems.push(`"${shortName(p.name)}" lacks the change asked: ${found.missing.join("; ")}`);
  }
  for (const name of Object.keys(changes.pipelines ?? {})) {
    if (!proposed.some((p) => shortName(p.name) === name)) problems.push(`"${name}" wasn't changed`);
  }
  return problems;
}

/**
 * M70-V3: a pipeline added to an App I have, not a second App: either the pipeline alone (app: that App), or that App
 * unchanged with it; equivalent to the example's.
 */
function addedPipelineDifferences(installed: Installed, example: AppWithPipelines, name: string, outcome: Outcome): string[] {
  const expected = example.pipelines.find((p) => shortName(p.name) === name);
  if (!expected) throw new Error(`The example has no pipeline "${name}"`);
  if (outcome.app && outcome.app.app.name !== installed.app.name) return [`made another App ("${outcome.app.app.name}") instead of adding to "${installed.app.name}"`];
  const problems: string[] = [];
  if (outcome.app) {
    const changed = diffApps(installed.app, outcome.app.app);
    if (changed.length > 0) problems.push(`"${installed.app.name}" changed: ${changed.join("; ")}`);
  }
  const added = proposedPipelines(outcome).filter((p) => !installed.pipelines.some((e) => shortName(e.name) === shortName(p.name)));
  if (added.length !== 1) return [...problems, `expected one pipeline added, got ${added.length}`];
  if (added[0].app !== installed.app.name) problems.push(`the pipeline isn't in "${installed.app.name}" (app: ${added[0].app ?? "none"})`);
  const app = outcome.app?.app ?? installed.app;
  problems.push(...pipelineDifferences(expected, added[0], catalog, { expected: example.app, actual: app }));
  return problems;
}

/** A turn as the results file keeps it. */
export interface SavedTurn {
  text: string;
  proposal: string | null;
  appProposal: { source: string; pipelines: string[] } | null;
  brief: { cannot?: string[] } | null;
}

/**
 * M67-V1: --rescore <results file>: each run's saved answers judged again by the eval's rules as they are now, without
 * calling the model (a change of the rules costs nothing to try). Its last App proposal, or its last pipeline's.
 */
/** A run as a results file keeps it, and as a recording does (M67-T6). */
export interface SavedRun {
  name: string;
  problems: string[];
  turns: SavedTurn[];
  /**
   * A recording's: the time zone it was made in, which the builder was told as the default and which an example's
   * schedule without one gets. Replayed in it.
   */
  timeZone?: string;
}

/** A run's saved answers judged by the eval's rules as they are now: its last App proposal, or its last pipeline's. */
export function rejudge(c: Case, r: SavedRun): string[] {
  zoneOfDefaults = r.timeZone ?? null;
  try {
    return rejudged(c, r);
  } finally {
    zoneOfDefaults = null;
  }
}

function rejudged(c: Case, r: SavedRun): string[] {
  const lastApp = r.turns.findLast((t) => t.appProposal)?.appProposal ?? null;
  const lastPipeline = r.turns.findLast((t) => t.proposal)?.proposal ?? null;
  try {
    const app = lastApp ? readAppSource(lastApp.source) : null;
    // A pipeline of an App I have compiles against it (M67-T2).
    const installed = installedOf(c);
    return judge(c, {
      // The model's error, as the run said it (it isn't in the turns).
      error: r.problems.find((p) => p.startsWith("error: "))?.slice("error: ".length) ?? null,
      proposed: lastApp || !lastPipeline ? null : compiled(lastPipeline, installed?.open?.app ?? installed?.app),
      app: app && lastApp ? { app, pipelines: lastApp.pipelines.map((p) => compiled(p, app)) } : null,
      said: r.turns.map((t) => [t.text, ...(t.brief?.cannot ?? [])].join(" ")).join(" "),
      order: orderOf(r.turns.map((t) => ({ proposed: !!(t.proposal || t.appProposal), brief: !!t.brief }))),
    });
  } catch (error) {
    // An answer saved before a step or an input was removed: it no longer compiles, which fails the case.
    return [`no longer compiles: ${error instanceof Error ? error.message : String(error)}`];
  }
}

/** M67-T6: the recorded good answers, one per case, replayed in CI (builder-recordings.spec.ts). */
export const RECORDINGS = resolve(__dirname, "recordings.json");

/**
 * M67-T6: --record <results files…>: of the runs in these files (oldest first), each case's newest one that passes by
 * the rules as they are now, kept in recordings.json with the ones already there that still pass. What a run's turns
 * keep is what judging needs: its texts, briefs and proposals.
 */
/** A run as recorded: its proposals; its texts only where they are judged (a rule, a missing capability); a brief's cannot. */
function recorded(c: Case, r: SavedRun): SavedRun {
  const said = !!(c.rule || c.missing);
  return {
    name: r.name,
    problems: [],
    timeZone: r.timeZone ?? defaultTimeZone(),
    turns: r.turns.map((t) => ({ text: said ? t.text : "", proposal: t.proposal, appProposal: t.appProposal, brief: t.brief && { cannot: t.brief.cannot ?? [] } })),
  };
}

function record(files: string[]): void {
  const cases = loadCases();
  const kept = new Map<string, SavedRun>();
  try {
    for (const r of JSON.parse(readFileSync(RECORDINGS, "utf8")) as SavedRun[]) kept.set(r.name, r);
  } catch {
    // None yet.
  }
  for (const file of [...files].sort()) {
    const saved = JSON.parse(readFileSync(resolve(file), "utf8")) as { results: SavedRun[] };
    for (const r of saved.results) {
      const c = cases.find((k) => k.name === r.name);
      if (c && rejudge(c, r).length === 0) kept.set(r.name, recorded(c, r));
    }
  }
  const recordings = cases.flatMap((c) => {
    const r = kept.get(c.name);
    return r && rejudge(c, r).length === 0 ? [r] : [];
  });
  writeFileSync(RECORDINGS, `${JSON.stringify(recordings, null, 2)}\n`);
  const missing = cases.filter((c) => !recordings.some((r) => r.name === c.name)).map((c) => c.name);
  console.log(`${recordings.length}/${cases.length} cases recorded in ${RECORDINGS}${missing.length > 0 ? `\nNot yet:\n  ${missing.join("\n  ")}` : ""}`);
}

function rescore(file: string): void {
  const saved = JSON.parse(readFileSync(resolve(file), "utf8")) as { results: SavedRun[] };
  const cases = loadCases();
  let passing = 0;
  for (const r of saved.results) {
    const c = cases.find((k) => k.name === r.name);
    if (!c) {
      console.log(`SKIP ${r.name}: no such case now`);
      continue;
    }
    const problems = rejudge(c, r);
    if (problems.length === 0) passing++;
    console.log(`${problems.length === 0 ? "PASS" : "FAIL"} ${r.name}${problems.length === 0 ? "" : `\n  ${problems.join("\n  ")}`}`);
  }
  console.log(`\n${passing}/${saved.results.length} runs pass, re-scored from ${file}`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
