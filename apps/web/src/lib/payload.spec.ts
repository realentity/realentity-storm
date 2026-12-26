import { type TargetView } from "@realentity/storm-shared";
import { describe, expect, it } from "vitest";
import { formatDuration, formatUsd, runStatus, statusLabel, statusTone } from "./format";
import { changedFields, editableText, fromText, newTargets, readEdits, toTick } from "./payload";

describe("payload editing", () => {
  const original = { to: "ana@acme.test", body: "Thanks", cc: ["x@acme.test"], meta: { a: 1 } };

  it("reads edited fields back: strings as text, others as JSON; reports fields that don't parse", () => {
    const texts = Object.fromEntries(Object.entries(original).map(([k, v]) => [k, editableText(v)]));
    expect(readEdits(original, texts)).toEqual({ ok: true, payload: original });

    expect(readEdits(original, { ...texts, body: "Thanks a lot", meta: '{"a": 2}' })).toEqual({
      ok: true,
      payload: { ...original, body: "Thanks a lot", meta: { a: 2 } },
    });
    expect(readEdits(original, { ...texts, cc: "[not json" })).toEqual({ ok: false, invalid: ["cc"] });
  });

  it("lists the changed top-level fields, as the decision records them", () => {
    expect(changedFields(original, { ...original, meta: { a: 1 } })).toEqual([]);
    expect(changedFields(original, { ...original, body: "Hi", cc: [] })).toEqual(["body", "cc"]);
  });

  it("flags targets an edit introduces, normalized like the worker (hosts for domains)", () => {
    const targets: TargetView[] = [
      { field: "to", kind: "recipient", value: "ana@acme.test", basis: "provenance", isNew: true },
      { field: "url", kind: "domain", value: "jobs.example.org", basis: "static", isNew: false },
    ];
    const edited = { to: "Bob@Other.test", url: "https://jobs.example.org/apply/2", body: "x" };
    expect(newTargets(targets, edited)).toEqual(["bob@other.test"]);
    expect(newTargets(targets, { ...edited, to: "ana@acme.test", url: "https://evil.example/x" })).toEqual(["evil.example"]);
  });

  // M59-T5
  it("ticks only the targets from data, not approved before, that the payload still sends to; each once", () => {
    const targets: TargetView[] = [
      { field: "to", kind: "recipient", value: "ana@acme.test", basis: null, isNew: true, from: "candidate" },
      { field: "cc", kind: "recipient", value: "ana@acme.test", basis: null, isNew: true, from: "candidate" },
      { field: "cc", kind: "recipient", value: "bo@acme.test", basis: "known", isNew: false, from: "candidate", knownSince: "2026-12-01T10:00:00.000Z" },
      { field: "url", kind: "domain", value: "site.example.com", basis: null, isNew: true, from: "tender" },
      { field: "reply", kind: "recipient", value: "cy@acme.test", basis: "provenance", isNew: true },
    ];
    const payload = { to: "Ana@acme.test", cc: ["ana@acme.test", "bo@acme.test"], url: "https://site.example.com/apply", reply: "cy@acme.test" };
    expect(toTick(targets, payload).map((t) => t.value)).toEqual(["ana@acme.test", "site.example.com"]);
    // Edited out, it needn't be ticked.
    expect(toTick(targets, { ...payload, to: "dee@acme.test", cc: [], url: "https://other.example.com/" }).map((t) => t.value)).toEqual([]);
    expect(fromText(targets[0])).toBe("from a candidate's data, written by a pipeline: never approved");
    expect(fromText(targets[2])).toMatch(/^from a candidate's data, approved /);
  });
});

describe("format", () => {
  it("money, durations and statuses", () => {
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(0.0014)).toBe("$0.0014");
    expect(formatUsd(12.5)).toBe("$12.50");
    expect(formatDuration("2026-10-31T08:00:00Z", "2026-10-31T08:00:01.250Z")).toBe("1.3 s");
    expect(formatDuration("2026-10-31T08:00:00Z", "2026-10-31T08:03:05Z")).toBe("3 min 5 s");
    expect(formatDuration("2026-10-31T08:00:00Z", null)).toBe("");
    expect(statusLabel("WAITING_FOR_USER")).toBe("waiting for you");
    // M54-T5: done, with items that failed
    expect(runStatus({ status: "DONE", failedItems: 2 })).toBe("DONE_WITH_FAILURES");
    expect(runStatus({ status: "DONE", failedItems: 0 })).toBe("DONE");
    expect(statusLabel(runStatus({ status: "DONE", failedItems: 1 }))).toBe("done with failures");
    expect(statusTone("DONE_WITH_FAILURES")).toBe("orange");
    expect(statusTone("FAILED")).toBe("red");
    expect(statusTone("SOMETHING_NEW")).toBe("secondary");
  });
});
