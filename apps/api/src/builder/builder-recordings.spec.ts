import { readFileSync } from "node:fs";
import { loadCases, RECORDINGS, rejudge, type SavedRun } from "../../evals/builder.eval";

const recordings = JSON.parse(readFileSync(RECORDINGS, "utf8")) as SavedRun[];
const cases = loadCases();

/**
 * The cases with no good answer yet: the real model's differs from the example in what matters (M67-T8). Recorded,
 * one leaves this list.
 */
const NOT_YET = [
  // M59-T8b: its Bluesky post (a login with http.session, then the post); recorded again from a paid run.
  "Announcements",
  // Scores leads with llm.score, and a Lead's client is a ref to the Client where the example keeps its name as text:
  // three runs alike, both Storm capabilities the example doesn't use (for the example Apps' review).
  "Clients",
  // Its nudge is email.draftReply with a follow-up instruction (email.draftFollowUp retired); recorded again from a paid run.
  "Follow-ups",
  // M59-T5c: a new Candidate's Invite button, its address a target from data; recorded again from a paid run.
  "Hiring",
  // No longer cut off (64,000 tokens, streamed); one request's URL taken from its item where the example's map
  // builds it: the same design, which the eval doesn't see through yet.
  "Lockbox",
  // Its nudge is email.draftReply with a follow-up instruction (email.draftFollowUp retired); recorded again from a paid run.
  "Meetings",
  // M59-T7b: List-Unsubscribe, bounces kept as Bounced, sent 100 an hour; recorded again from a paid run.
  "Newsletter",
  // M78-T2: its shops' pages read with page.data, the offer chosen in data.map; recorded again from a paid run.
  "Prices watched across shops",
  // M59-T5c: a new Tender's Apply button; recorded again from a paid run.
  "Tenders scored against my profile, forms filled for me",
  // Its recorded answer put a number in http.fetch's query (count: 1), which the compiler now refuses (M67-I1): it
  // would have failed on its first run. Recorded again from a paid run.
  "Trips with bookings from email, reminders and briefings",
  // M68-T5: new; recorded from a paid run.
  "a list that shows a field of what its items point at: the merchant's email beside each paper (M68-T5)",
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
