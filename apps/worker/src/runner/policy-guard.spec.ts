import { type CompiledPolicy } from "@realentity/storm-shared";
import * as fc from "fast-check";
import { type StepDefinition } from "@realentity/storm-steps";
import { z } from "zod";
import { PolicyGuard, PolicyViolation } from "./policy-guard";

const send = { type: "test.send", sideEffect: true, targets: { to: "recipient" }, input: z.object({ to: z.string() }) } as unknown as StepDefinition;
const policy = (extra: Partial<CompiledPolicy> = {}): CompiledPolicy => ({
  allowedDomains: [],
  allowedRecipients: [],
  provenance: [{ stepId: "write", field: "to", kind: "recipient", source: "item.email", data: "candidate" }],
  ...extra,
});
const check = (p: CompiledPolicy, to: string, approved: string[] = [], known = new Map<string, Date>()) =>
  PolicyGuard.check(p, send, "write", { to }, () => to, approved, known);

// M59-T5: a target from an App's data
describe("a target from data", () => {
  it("is never taken for its own provenance: the item holds it, so that proves nothing", () => {
    expect(check(policy(), "Ana@Client.example")).toEqual([{ field: "to", kind: "recipient", value: "ana@client.example", basis: null, isNew: true, from: "candidate" }]);
  });

  it("is known with the App's approval, approved when ticked, static when the pipeline writes it", () => {
    const since = new Date("2026-12-01T10:00:00.000Z");
    expect(check(policy(), "ana@client.example", [], new Map([["recipient:ana@client.example", since]]))[0]).toEqual({
      field: "to",
      kind: "recipient",
      value: "ana@client.example",
      basis: "known",
      isNew: false,
      from: "candidate",
      knownSince: since.toISOString(),
    });
    // Another kind's approval of the same text is not this one's.
    expect(check(policy(), "ana@client.example", [], new Map([["domain:ana@client.example", since]]))[0].basis).toBeNull();
    expect(check(policy(), "ana@client.example", ["ana@client.example"])[0]).toMatchObject({ basis: "approved", isNew: true, from: "candidate" });
    expect(check(policy({ allowedRecipients: ["ana@client.example"] }), "ana@client.example")[0]).toEqual({
      field: "to",
      kind: "recipient",
      value: "ana@client.example",
      basis: "static",
      isNew: false,
    });
  });

  it("waits at the gate when new; the step refuses it unless known or ticked", () => {
    expect(PolicyGuard.atGate(policy(), send, "write", { to: "ana@client.example" }, () => undefined)).toHaveLength(1);
    expect(() => PolicyGuard.enforce(policy(), send, "write", { to: "ana@client.example" }, () => undefined)).toThrow(PolicyViolation);
    expect(() => PolicyGuard.enforce(policy(), send, "write", { to: "ana@client.example" }, () => undefined, ["ana@client.example"])).not.toThrow();
    // Any other target the guard refuses is refused at the gate too.
    const plain = policy({ provenance: [{ stepId: "write", field: "to", kind: "recipient", source: "search.to" }] });
    expect(() => PolicyGuard.atGate(plain, send, "write", { to: "eve@else.example" }, () => "bob@client.example")).toThrow(
      'Policy refused recipient "eve@else.example" (to)',
    );
  });
});

const fetch = { type: "test.fetch", sideEffect: true, targets: { url: "domain" }, input: z.object({ url: z.string() }) } as unknown as StepDefinition;
const open = (extra: Partial<CompiledPolicy> = {}): CompiledPolicy => ({ allowedDomains: [], allowedRecipients: [], provenance: [], ...extra });

// docs/design.md §2.2: what the guard can't read as an address or an http(s) URL is never allowed
describe("a target the guard can't read", () => {
  const unreadable: [string, StepDefinition, unknown][] = [
    ["a number for an address", send, 42],
    ["an address without a domain", send, "ana@client"],
    ["an address with a space", send, "ana smith@client.example"],
    ["an ftp URL", fetch, "ftp://files.example.com/a"],
    ["a javascript: URL", fetch, "javascript:alert(1)"],
    ["text that isn't a URL", fetch, "files.example.com"],
    ["an object for a URL", fetch, { href: "https://files.example.com" }],
  ];

  it.each(unreadable)("%s: refused, even listed, approved and equal to its source", (_what, step, value) => {
    const field = step === send ? "to" : "url";
    const listed = String(value);
    const p = open({
      allowedDomains: [listed],
      allowedRecipients: [listed],
      provenance: [{ stepId: "write", field, kind: step === send ? "recipient" : "domain", source: "search.value" }],
    });
    const args = [p, step, "write", { [field]: value }, () => value, [listed]] as const;
    expect(PolicyGuard.check(...args)).toEqual([{ field, kind: step === send ? "recipient" : "domain", value: listed, basis: null, isNew: true }]);
    expect(() => PolicyGuard.enforce(...args)).toThrow(PolicyViolation);
    expect(() => PolicyGuard.atGate(...args)).toThrow(PolicyViolation);
  });

  it("from an App's data too: it doesn't wait at the gate, it is refused there", () => {
    expect(() => PolicyGuard.atGate(policy(), send, "write", { to: "not an address" }, () => undefined)).toThrow(
      'Policy refused recipient "not an address" (to)',
    );
  });

  it("refuses the whole list when one of its targets can't be read", () => {
    const p = open({ allowedDomains: ["files.example.com"] });
    expect(() => PolicyGuard.enforce(p, fetch, "write", { url: ["https://files.example.com/a", "ftp://files.example.com/b"] }, () => undefined)).toThrow(
      'Policy refused domain "ftp://files.example.com/b" (url)',
    );
  });

  it("reads an http(s) URL by its host, lowercased; an address trimmed and lowercased", () => {
    const p = open({ allowedDomains: ["files.example.com"], allowedRecipients: ["ana@client.example"] });
    expect(PolicyGuard.enforce(p, fetch, "write", { url: "HTTP://Files.Example.com/a?b=1" }, () => undefined)[0]).toMatchObject({ value: "files.example.com", basis: "static" });
    expect(PolicyGuard.enforce(p, send, "write", { to: "  Ana@Client.example " }, () => undefined)[0]).toMatchObject({ value: "ana@client.example", basis: "static" });
  });

  it("a step without targets has nothing to check", () => {
    const quiet = { type: "test.quiet", sideEffect: true, input: z.object({}) } as unknown as StepDefinition;
    expect(PolicyGuard.enforce(open(), quiet, "write", { to: "anyone" }, () => undefined)).toEqual([]);
  });
});

// M73-T4 (the mutants that survived): a target allowed by where it comes from, a value an earlier step produced
describe("a target by its provenance", () => {
  const replyTo = () => open({ provenance: [{ stepId: "write", field: "to", kind: "recipient", source: "fetch.from" }] });

  it("equal to what its source step produced (any case, one of a list): allowed by it; another is refused", () => {
    const p = replyTo();
    const from = () => ["Ana@Client.example", "bob@client.example"];
    expect(PolicyGuard.enforce(p, send, "write", { to: "ana@client.example" }, from)[0]).toMatchObject({ basis: "provenance", isNew: true });
    expect(PolicyGuard.check(p, send, "write", { to: "eve@client.example" }, from)[0]).toMatchObject({ basis: null });
    // A source value that isn't an address proves nothing.
    expect(PolicyGuard.check(p, send, "write", { to: "ana@client.example" }, () => ["not an address", 7])[0]).toMatchObject({ basis: null });
  });

  it("the rule of its own step and field only: another step's, or another field's, proves nothing", () => {
    const from = () => "ana@client.example";
    const others = open({
      provenance: [
        { stepId: "other", field: "to", kind: "recipient", source: "fetch.from" },
        { stepId: "write", field: "cc", kind: "recipient", source: "fetch.from" },
      ],
    });
    expect(PolicyGuard.check(others, send, "write", { to: "ana@client.example" }, from)[0]).toMatchObject({ basis: null });
  });
});

// M73-T4: for any recipients, generated (fast-check)
describe("a recipient, for any address", () => {
  const address = fc.tuple(fc.stringMatching(/^[a-z0-9]{1,12}$/), fc.domain()).map(([local, domain]) => `${local}@${domain}`);
  const anyCase = (text: string, upper: boolean[]) => [...text].map((c, i) => (upper[i % Math.max(upper.length, 1)] ? c.toUpperCase() : c)).join("");
  const plain = (to: string, listed: string[], approved: string[] = []) =>
    PolicyGuard.check(open({ allowedRecipients: listed }), send, "write", { to }, () => undefined, approved);

  it("one on the list is allowed in any case; one off it, not ticked, is refused", () => {
    fc.assert(
      fc.property(address, fc.array(address, { maxLength: 5 }), fc.array(fc.boolean(), { minLength: 1 }), (to, others, upper) => {
        const written = anyCase(to, upper);
        expect(plain(written, [to, ...others])[0].basis).toBe("static");
        fc.pre(!others.includes(to));
        expect(plain(written, others)[0]).toMatchObject({ basis: null, isNew: true });
        expect(() => PolicyGuard.enforce(open({ allowedRecipients: others }), send, "write", { to: written }, () => undefined)).toThrow(PolicyViolation);
      }),
    );
  });

  it("one ticked at the gate is allowed, only as it was ticked", () => {
    fc.assert(
      fc.property(address, address, (to, other) => {
        fc.pre(to !== other);
        expect(plain(to, [], [to])[0].basis).toBe("approved");
        expect(plain(to, [], [other])[0].basis).toBeNull();
      }),
    );
  });
});

