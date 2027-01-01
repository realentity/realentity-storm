import { exampleFiles, exampleYaml, testFixture } from "@realentity/storm-shared/example-files";
import { config } from "dotenv";
import { readAppPackage, readAppSource, systemAppDefinition, systemAppOfAcronym } from "@realentity/storm-shared";
import { acronymFromTitle, appAcronym, defaultTimeZone, listPageOf, type AppDefinition, type CompiledDefinition } from "@realentity/storm-shared";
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
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { resolve } from "node:path";

/**
 * M7-V1, M67-V1 (docs/design.md test strategy: LLM eval with the real Claude API, run by hand):
 *   pnpm --filter @realentity/storm-api eval:builder [--only <text>] [--runs 3] [--max-turns 4] [--list]
 *     [--model <a Claude model>] [--base-url http://localhost:11434/v1 --model qwen3:14b]
 * The builder (its prompt, tools and model) recreates each example App and pipeline from a plain description of it
 * (evals/builder-cases.json), and the result must be equivalent in what matters (@realentity/storm-steps'
 * appDifferences, pipelineDifferences). Also: an edit in a pipeline's chat changes only what was asked (M7-T3), and a
 * request the catalog can't serve yet is answered with what is missing instead of a pipeline (M7-T2).
 * M72-T10: on the engine, as a chat runs it: each case through a test api with its database (Docker), under jest
 * (builder.eval-spec.ts, builder-run.ts).
 * --list prints the cases and the capability matrix (M67-T4) without calling the model; --rescore <results file>
 * judges a run's saved answers again by the rules as they are now, without calling it either.
 * Writes evals/results/<date>-builder.json (kept out of the repository).
 */
config({ path: resolve(__dirname, "../../../.env"), quiet: true });

export interface Case {
  name: string;
  description: string;
  /** "apps/<id>.yaml": an App; "system/<folder>/<id>.yaml" (M77): one of Storm's own Apps; null: nothing may be proposed. */
  file: string | null;
  /** A pipeline-bound chat: this pipeline is the current version. */
  current?: string;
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
  /** M68-T5: with `changes`, the columns each type's list must show once changed (by field, a ref's "seller.email" too). */
  columns?: Record<string, string[]>;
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
export function simulatedUser(c: Case, reply: number): string {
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
  // M77-T2: a pipeline of one of Storm's own Apps compiles against its definition.
  const named = (parseYaml(text) as { app?: unknown } | null)?.app;
  const system = !app && typeof named === "string" ? systemAppOfAcronym(named) : null;
  if (system) app = systemAppDefinition(system);
  // M77-T3c1: one written again in its chat keeps its App: one of the user's that keeps nothing (a small App of its own).
  else if (!app && typeof named === "string") app = readAppSource(`title: ${named}\nacronym: ${named}\n`);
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

const examplePipeline = (file: string) => compiled(exampleYaml(file.replace(/^system\/[^/]+\//, "")));

/** A pipeline's name without its App's ("Tasks · Due" → "Due"). */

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
    .filter((p) => !without.includes(p.title));
  if (!c.editor) return { app, source, pipelines, open: null };
  if (!source.includes(c.editor.find)) throw new Error(`${c.name}: the App's source has no "${c.editor.find}"`);
  const edited = source.replace(c.editor.find, c.editor.replace);
  return { app, source, pipelines, open: { app: readAppSource(edited), source: edited } };
}

/** M67-T4: each capability, with the cases whose example uses it; the ones no case uses are gaps. */
export function matrix(cases: Case[]): { covered: Record<string, string[]>; gaps: string[] } {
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
  const cases = loadCases().filter((c) => !only || only.some((o) => c.name.toLowerCase().includes(o) || c.file?.includes(o)));
  const { gaps } = matrix(loadCases());
  const saved = flag("--rescore");
  if (saved) return rescore(saved);
  // M67-T6: --record <results files…>: every argument after it.
  if (args.includes("--record")) return record(args.slice(args.indexOf("--record") + 1));
  if (args.includes("--list")) {
    for (const c of cases) console.log(`${c.name}${c.file ? ` (${c.file})` : ""}`);
    console.log(`\n${cases.length} cases. Capabilities no case uses (${gaps.length}): ${gaps.join(", ") || "none"}`);
    return;
  }
  // M72-T10: the cases run on the engine, through a test api with its database (Docker), under jest as the api's tests
  // are (builder.eval-spec.ts); these flags go with them.
  const options = {
    only,
    runs: Number(flag("--runs") ?? 1),
    maxTurns: Number(flag("--max-turns") ?? 4),
    model: flag("--model"),
    baseUrl: flag("--base-url"),
  };
  const jest = spawnSync("npx", ["jest", "-c", "evals/jest-eval.config.js", "--runInBand"], {
    cwd: resolve(__dirname, ".."),
    stdio: "inherit",
    shell: true,
    env: { ...process.env, STORM_EVAL: JSON.stringify(options) },
  });
  process.exitCode = jest.status ?? 1;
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
    for (const [type, wanted] of Object.entries(c.columns ?? {})) {
      const shown = outcome.app && Object.hasOwn(outcome.app.app.types, type) ? listPageOf(outcome.app.app, type).columns.map((col) => col.field) : [];
      const lacking = wanted.filter((field) => !shown.includes(field));
      if (lacking.length > 0) problems.push(`the list of ${type} doesn't show ${lacking.join(", ")} (it shows ${shown.join(", ") || "nothing"})`);
    }
  } else if (installed && c.pipeline && c.file) {
    problems.push(...addedPipelineDifferences(installed, exampleApp(c.file), c.pipeline, outcome));
  } else if (c.file?.startsWith("apps/")) {
    if (!app) problems.push(proposed ? "proposed a pipeline, not an App" : "no App proposed");
    else problems.push(...appDifferences(exampleApp(c.file), app, catalog));
  } else if (c.file) {
    if (!proposed) problems.push("no proposal");
    else problems.push(...pipelineDifferences(examplePipeline(c.file), proposed, catalog));
  } else if (c.current) {
    // M77-T5: a test fixture, no longer an example.
    const fixture = compiled(testFixture(c.current));
    if (!proposed) problems.push("no proposal");
    else {
      // M77-T3c1: it was saved in a small App of its own; a proposal that leaves its App out stays in it.
      const own = acronymFromTitle(fixture.title) ?? undefined;
      const current = { ...fixture, app: proposed.app === undefined ? undefined : own };
      const changes = diffDefinitions(current, keptAcronym(proposed, current)).changes;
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
  if (outcome.app && outcome.app.app.title !== installed.app.title) return [`proposed another App ("${outcome.app.app.title}"), not a change to "${installed.app.title}"`];
  if (!outcome.app && !outcome.proposed) return ["no proposal"];
  // M74-T2c1: the example's text has no acronym; the proposal has the App's.
  const { extra, missing } = unmatched(outcome.app ? diffApps({ ...start, acronym: outcome.app.app.acronym }, outcome.app.app) : [], changes.app ?? [], changes.alsoFine);
  if (extra.length > 0) problems.push(`the App changed beyond what was asked: ${extra.join("; ")}`);
  if (missing.length > 0) problems.push(`the App lacks the change asked: ${missing.join("; ")}`);
  const proposed = proposedPipelines(outcome);
  for (const p of proposed) {
    const before = installed.pipelines.find((e) => e.title === p.title);
    if (!before) {
      problems.push(`pipeline "${p.title}" added`);
      continue;
    }
    const lines = diffDefinitions(before, keptAcronym(p, before)).summary.split("\n").filter(Boolean);
    const found = unmatched(lines, changes.pipelines?.[p.title] ?? []);
    if (found.extra.length > 0) problems.push(`"${p.title}" changed beyond what was asked: ${found.extra.join("; ")}`);
    if (found.missing.length > 0) problems.push(`"${p.title}" lacks the change asked: ${found.missing.join("; ")}`);
  }
  for (const name of Object.keys(changes.pipelines ?? {})) {
    if (!proposed.some((p) => p.title === name)) problems.push(`"${name}" wasn't changed`);
  }
  return problems;
}

/**
 * M70-V3: a pipeline added to an App I have, not a second App: either the pipeline alone (app: that App), or that App
 * unchanged with it; equivalent to the example's.
 */
function addedPipelineDifferences(installed: Installed, example: AppWithPipelines, name: string, outcome: Outcome): string[] {
  const expected = example.pipelines.find((p) => p.title === name);
  if (!expected) throw new Error(`The example has no pipeline "${name}"`);
  if (outcome.app && outcome.app.app.title !== installed.app.title) return [`made another App ("${outcome.app.app.title}") instead of adding to "${installed.app.title}"`];
  const problems: string[] = [];
  if (outcome.app) {
    const changed = diffApps({ ...installed.app, acronym: outcome.app.app.acronym }, outcome.app.app);
    if (changed.length > 0) problems.push(`"${installed.app.title}" changed: ${changed.join("; ")}`);
  }
  const added = proposedPipelines(outcome).filter((p) => !installed.pipelines.some((e) => e.title === p.title));
  if (added.length !== 1) return [...problems, `expected one pipeline added, got ${added.length}`];
  if (added[0].app !== appAcronym(installed.app)) problems.push(`the pipeline isn't in "${installed.app.title}" (app: ${added[0].app ?? "none"})`);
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
    // A pipeline of an App I have compiles against it (M67-T2).
    const installed = installedOf(c);
    const read = lastApp ? readAppSource(lastApp.source) : null;
    // Row 54: an answer recorded before Apps had a category keeps the one of the App it changed, as the model, shown it,
    // keeps it (recorded-chat.ts does the same). A live run is judged as it answers.
    const had = (installed?.open?.app ?? installed?.app)?.category;
    const app = read && read.category === undefined && had !== undefined ? { ...read, category: had } : read;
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

/**
 * M74-T2c1: the proposal compared without an acronym the example's text doesn't have (a saved pipeline's is kept in its
 * proposal; an example leaves it out). M74-T2c2: one the proposal leaves out is the example's (from its key): a save
 * keeps it.
 */
function keptAcronym(proposed: CompiledDefinition, example: CompiledDefinition): CompiledDefinition {
  if (example.acronym !== undefined) return { ...proposed, acronym: proposed.acronym ?? example.acronym };
  const { acronym: _, ...rest } = proposed;
  return rest;
}
