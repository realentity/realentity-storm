import { type CompiledPolicy } from "@realentity/storm-shared";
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
