import type { BuilderCheckView } from "@realentity/storm-shared";

/**
 * M72-T4: what the check found when the proposal was made: what Save would refuse, and what it would ask about; what
 * the builder changed beyond its plan (M72-T6). That its parts fit together doesn't say it works: nothing was run.
 */
export function ProposalCheck({ check }: Readonly<{ check: BuilderCheckView }>) {
  const { errors, warnings, beyond = [] } = check;
  if (errors.length === 0 && warnings.length === 0 && beyond.length === 0) {
    return (
      <div className="small text-secondary" data-testid="proposal-check">
        Checked when proposed: it fits together. Nothing was run.
      </div>
    );
  }
  return (
    <div data-testid="proposal-check">
      {errors.length > 0 && (
        <div className="alert alert-danger mb-0">
          <div className="fw-bold mb-1">It doesn't fit together: when it was checked, Save would have refused it</div>
          <ul className="small mb-0 ps-3">
            {errors.map((e) => (
              <li key={`${e.path}:${e.message}`}>
                {e.path && <code className="me-1">{e.path}</code>}
                {e.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {beyond.length > 0 && (
        <div className={`alert alert-warning mb-0 ${errors.length > 0 ? "mt-2" : ""}`} data-testid="beyond-plan">
          <div className="fw-bold mb-1">Also changed, not in the plan</div>
          <ul className="small mb-0 ps-3">
            {beyond.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        </div>
      )}
      {warnings.length > 0 && (
        <div className={`alert alert-warning mb-0 ${errors.length + beyond.length > 0 ? "mt-2" : ""}`}>
          <div className="fw-bold mb-1">To decide before you save it, when it was checked</div>
          <ul className="small mb-0 ps-3">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
