import { hostMatches, type CompiledPolicy, type TargetKind } from "@realentity/storm-shared";
import { type StepDefinition } from "@realentity/storm-steps";

export interface TargetCheck {
  field: string;
  kind: TargetKind;
  /** The host for domains, the address for recipients. */
  value: string;
  /**
   * static: in the pipeline's allowlist. provenance: equals the value its source step actually produced. approved:
   * ticked at this gate. known (M59-T5): a target from data the App has an approval for.
   */
  basis: "static" | "provenance" | "approved" | "known" | null;
  /** Not in the static allowlist, nor known: the gate highlights it ("New domain: X"). */
  isNew: boolean;
  /** M59-T5: a target from data: the App's type whose data item holds it (approved once in Storm, then known). */
  from?: string;
  /** M59-T5: a known one: when the App first approved it (ISO). */
  knownSince?: string;
}

/** M59-T5: the App's approvals of targets from data, by `kind:value`. */
export type KnownTargets = ReadonlyMap<string, Date>;

export class PolicyViolation extends Error {}

/**
 * Run-time side of the pipeline policy (docs/design.md §2.2): what a side-effect step targets must be in the static lists,
 * equal to what its provenance source produced, or explicitly approved as new at the gate.
 */
export class PolicyGuard {
  /** Classifies every target of a side-effect payload. `sourceValue` resolves a provenance source path in the run. */
  static check(
    policy: CompiledPolicy,
    definition: StepDefinition,
    stepId: string,
    payload: Record<string, unknown>,
    sourceValue: (path: string) => unknown,
    approvedNew: readonly string[] = [],
    known: KnownTargets = new Map(),
  ): TargetCheck[] {
    const checks: TargetCheck[] = [];
    for (const [field, kind] of Object.entries(definition.targets ?? {})) {
      const raw = payload[field];
      if (raw === undefined) continue;
      const rule = policy.provenance.find((r) => r.stepId === stepId && r.field === field);
      // M59-T5: a target from data is checked against the App's approvals, never against what the item holds.
      const fromSource = rule && !rule.data ? normalizeAll(sourceValue(rule.source), kind) : [];
      for (const entry of Array.isArray(raw) ? (raw as unknown[]) : [raw]) {
        const value = normalize(entry, kind);
        if (value === null) {
          checks.push({ field, kind, value: String(entry), basis: null, isNew: true });
          continue;
        }
        const isStatic = kind === "domain" ? hostMatches(value, policy.allowedDomains) : policy.allowedRecipients.includes(value);
        if (rule?.data && !isStatic) {
          const since = known.get(`${kind}:${value}`);
          if (since) checks.push({ field, kind, value, basis: "known", isNew: false, from: rule.data, knownSince: since.toISOString() });
          else checks.push({ field, kind, value, basis: approvedNew.includes(value) ? "approved" : null, isNew: true, from: rule.data });
          continue;
        }
        const basis = isStatic ? "static" : fromSource.includes(value) ? "provenance" : approvedNew.includes(value) ? "approved" : null;
        checks.push({ field, kind, value, basis, isNew: !isStatic });
      }
    }
    return checks;
  }

  /** Throws unless every target is allowed. */
  static enforce(...args: Parameters<typeof PolicyGuard.check>): TargetCheck[] {
    return refuse(PolicyGuard.check(...args), (c) => c.basis === null);
  }

  /**
   * At the gate: as enforce, but a target from data the App has no approval for waits for the user (M59-T5), marked new
   * with where it comes from, approved only in Storm, ticked.
   */
  static atGate(...args: Parameters<typeof PolicyGuard.check>): TargetCheck[] {
    return refuse(PolicyGuard.check(...args), (c) => c.basis === null && !c.from);
  }
}

/** The checks, unless one is refused. */
function refuse(checks: TargetCheck[], refused: (check: TargetCheck) => boolean): TargetCheck[] {
  const out = checks.filter(refused);
  if (out.length > 0) throw new PolicyViolation(`Policy refused ${out.map((c) => `${c.kind} "${c.value}" (${c.field})`).join(", ")}`);
  return checks;
}

function normalizeAll(value: unknown, kind: TargetKind): string[] {
  const values = Array.isArray(value) ? (value as unknown[]) : [value];
  return values.map((v) => normalize(v, kind)).filter((v): v is string => v !== null);
}

/** Domains compare by host (from a URL), recipients by lowercase address. */
function normalize(value: unknown, kind: TargetKind): string | null {
  if (typeof value !== "string") return null;
  if (kind === "recipient") return /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(value.trim()) ? value.trim().toLowerCase() : null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}
