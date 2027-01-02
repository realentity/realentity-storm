import { readFileSync } from "node:fs";
import { loadCases, RECORDINGS, rejudge, type SavedRun } from "../../evals/builder.eval";

const recordings = JSON.parse(readFileSync(RECORDINGS, "utf8")) as SavedRun[];
const cases = loadCases();

/**
 * The cases with no good answer yet: the real model's differs from the example in what matters (M67-T8). Recorded,
 * one leaves this list.
 */
const NOT_YET = [
  // M73-T8: its organization's secrets in a request of their own (four where the example makes three): a design of its
  // own, not the example's.
  "Lockbox",
  // M83 to M85: the new example Apps, recorded in the paid run before the next release (agreed then).
  "Feeds",
  "Mentions",
  "Page watch",
  "Newsletter digest",
  "Domains",
  "Vulnerabilities",
  "CI failures",
  "Errors",
  "Cloud cost",
  "Support desk",
  "Spending",
  "Health",
  "Journal",
];

// M67-T6 (with M70-T8): the builder's good answers, recorded from paid runs (eval:builder --record), judged again on
// every change: a change to the catalog, the compiler or what makes an answer equivalent that breaks one fails here.
// A change to the prompt is the real-model suite's to find (eval:builder, by hand). Each is judged in the zone it was
// made in (a schedule without one gets it), so it is the same here and in CI.
describe("the builder's recorded answers (M67-T6)", () => {
  it("every case has one but the ones not yet, and every one is a case's, with the zone it was made in", () => {
    expect(cases.filter((c) => !recordings.some((r) => r.name === c.name)).map((c) => c.name)).toEqual(NOT_YET);
    expect(recordings.filter((r) => !cases.some((c) => c.name === r.name)).map((r) => r.name)).toEqual([]);
    expect(recordings.filter((r) => !r.timeZone).map((r) => r.name)).toEqual([]);
  });

  it("a recording that no longer fits fails: its proposal gone, its pipeline's schedule changed, another zone", () => {
    const tables = recordings.find((r) => r.name.startsWith("Tables"))!;
    const c = cases.find((k) => k.name === tables.name)!;
    expect(rejudge(c, { ...tables, turns: tables.turns.map((t) => ({ ...t, proposal: null, appProposal: null })) })).toEqual(["no App proposed"]);
    const app = tables.turns.findLast((t) => t.appProposal)!.appProposal!;
    const daily = { ...app, pipelines: app.pipelines.map((p) => p.replace(/schedule: .*/, 'schedule: "0 7 * * *"')) };
    expect(daily.pipelines).not.toEqual(app.pipelines);
    expect(rejudge(c, { ...tables, turns: [{ ...tables.turns.at(-1)!, appProposal: daily }] })).toEqual([expect.stringMatching(/trigger: /)]);
    // Told one zone and recorded as made in another: its schedule's zone isn't the example's.
    expect(rejudge(c, { ...tables, timeZone: "America/New_York" })).toEqual([expect.stringMatching(/trigger: .*America\/New_York/)]);
  });

  it.each(recordings.map((r) => [r.name, r] as const))("%s: still equivalent to what the case expects", (name, r) => {
    expect(rejudge(cases.find((c) => c.name === name)!, r)).toEqual([]);
  });
});
