import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { exampleFiles } from "@realentity/storm-shared/example-files";
import { readAppPackage, systemAppOfAcronym } from "@realentity/storm-shared";
import { DryRuns, problemsOf } from "./support/dry-run";

jest.setTimeout(120_000);

/** What a recording keeps of the builder's answer (apps/api/evals/builder.eval.ts): its proposals, as YAML. */
interface Recording {
  name: string;
  turns: { proposal: string | null; appProposal: { source: string; pipelines: string[] } | null }[];
}

interface CaseStart {
  name: string;
  /** An example App the user has, without these of its pipelines (short names). */
  installed?: { file: string; without?: string[] };
}

const EVALS = resolve(__dirname, "../../api/evals");
const read = <T>(file: string): T => JSON.parse(readFileSync(resolve(EVALS, file), "utf8")) as T;
const recordings = read<Recording[]>("recordings.json");
const starts = [...read<CaseStart[]>("builder-cases.json"), ...read<CaseStart[]>("builder-conversations.json")];

/** A pipeline's title, as its YAML writes it (plain or in quotes). */
const nameOf = (source: string) => /^title:\s*(.+?)\s*$/m.exec(source)![1].replace(/^(["'])(.*)\1$/, "$2");

/**
 * The App and pipelines an answer leaves the user with: its App (or the one they had), and its pipelines with the ones
 * they had that it didn't change, all run against it.
 */
function resultOf(r: Recording): { app: string | null; pipelines: string[] } {
  const lastApp = r.turns.findLast((t) => t.appProposal)?.appProposal ?? null;
  const proposed = lastApp ? lastApp.pipelines : [r.turns.findLast((t) => t.proposal)!.proposal!];
  const had = starts.find((c) => c.name === r.name)?.installed;
  if (!had) return { app: lastApp?.source ?? ownApp(proposed), pipelines: proposed };
  const [app, ...pipelines] = readAppPackage(exampleFiles()[had.file.replace(/^apps\/|\.yaml$/g, "")]).documents.map((d) => d.source);
  const changed = new Set(proposed.map(nameOf));
  const kept = pipelines.filter((p) => !changed.has(nameOf(p)) && !had.without?.includes(nameOf(p)));
  return { app: lastApp?.source ?? app, pipelines: [...kept, ...proposed] };
}

/**
 * M73-T8: a pipeline written again in its chat keeps the App it names, one of the user's that keeps nothing (a small App
 * of its own), as the eval compiles it (apps/api/evals/builder.eval.ts, M77-T3c1); one of Storm's own is there already.
 */
function ownApp(pipelines: string[]): string | null {
  const named = pipelines.map((p) => /^app:\s*(\w+)\s*$/m.exec(p)?.[1]).find(Boolean);
  return named && !systemAppOfAcronym(named) ? `title: ${named}\nacronym: ${named}\n` : null;
}

/**
 * Answers whose dry run fails for a reason found here and not fixed yet (M67-I1): each a follow-up. Only for this reason;
 * anything else that fails is an answer that doesn't run.
 */
// M73-T8: none; the answers recorded again run (Papers', the two rules' of M67-T3).
const KNOWN: Record<string, RegExp> = {};

// M67-I1: the builder's recorded good answers (M67-T6) installed as they would be saved, each on its own, and every
// pipeline of theirs run as a dry run on the generic steps: an answer that compiles but doesn't run fails here.
describe("every recorded answer installs and runs as a dry run", () => {
  const runs = new DryRuns();

  beforeAll(() => runs.start());
  afterEach(() => runs.clear());
  afterAll(() => runs.stop());

  it("has the recordings, and every known failure is a recording's", () => {
    // M73-T8: recorded again from the paid run; the ones not yet are builder-recordings.spec.ts' NOT_YET.
    expect(recordings.length).toBeGreaterThanOrEqual(36);
    expect(Object.keys(KNOWN).filter((name) => !recordings.some((r) => r.name === name))).toEqual([]);
  });

  const proposing = recordings.filter((r) => r.turns.some((t) => t.proposal || t.appProposal));
  it.each(proposing.map((r) => [r.name, r] as const))("%s: each pipeline's dry run is DONE, no step failed", async (name, r) => {
    const result = resultOf(r);
    const app = result.app ? await runs.installApp(result.app) : undefined;
    const pipelines = await runs.save(result.pipelines, app);
    expect(pipelines.length).toBeGreaterThan(0);
    const problems = await problemsOf(runs, pipelines);
    const known = KNOWN[name];
    // A known one fails as it is known to (the run's summary and the step both say it), and only so: fixed, it leaves KNOWN.
    expect(problems.filter((p) => !known?.test(p))).toEqual([]);
    if (known) expect(problems).not.toEqual([]);
  });
});
