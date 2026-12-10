import { type BuilderPlan, type BuilderPlanPartStatus, type BuilderPlanView } from "@realentity/storm-shared";
import { IconClipboardText } from "@tabler/icons-react";
import { useState } from "react";

const STATUS: Record<BuilderPlanPartStatus, { label: string; badge: string }> = {
  planned: { label: "planned", badge: "bg-secondary-lt" },
  built: { label: "built", badge: "bg-blue-lt" },
  saved: { label: "saved", badge: "bg-green-lt" },
};

/**
 * M70-T2, M72-T3: the plan, as the builder stated it in a message: what it will make (the App with its types and pages,
 * each pipeline: what starts it, what it does, what waits for me, what it sends), for a change what changes and what
 * stays, what I set up after, and what Storm can't do of what I asked. A new idea is built after I agree or change it.
 */
/** `asks`: it waits for my answer (a new idea's plan, nothing proposed with it). */
export function PlanCard({ plan, version, asks }: Readonly<{ plan: BuilderPlan; version: number; asks: boolean }>) {
  return (
    <div className="card" data-testid="builder-plan">
      <div className="card-header">
        <h3 className="card-title d-flex align-items-center gap-2">
          <IconClipboardText size={18} className="text-azure" />
          {version > 1 ? `The plan, changed (version ${version})` : "What I'll make"}
        </h3>
      </div>
      <div className="card-body">
        <PlanBody plan={plan} />
        {asks && <div className="small text-secondary mt-3">Agree, or say what to change: I'll propose it after your answer.</div>}
      </div>
    </div>
  );
}

/**
 * M72-T3: the chat's plan as it is now, beside the chat: how far each part is (planned, built, saved), and the whole
 * plan on demand. What is current is this, not what was said before it.
 */
export function PlanBeside({ plan }: Readonly<{ plan: BuilderPlanView }>) {
  const [open, setOpen] = useState(false);
  const built = plan.parts.filter((p) => p.status !== "planned").length;
  return (
    <div className="card" data-testid="plan-beside">
      <div className="card-header">
        <h3 className="card-title d-flex align-items-center gap-2">
          <IconClipboardText size={18} className="text-azure" />
          The plan
        </h3>
        <span className="card-subtitle ms-auto small text-secondary" data-testid="plan-progress">
          version {plan.version}
          {plan.parts.length > 0 && `, ${built} of ${plan.parts.length} built`}
        </span>
      </div>
      <div className="card-body">
        <div className="mb-2">{plan.plan.summary}</div>
        {plan.parts.length > 0 && (
          <ul className="list-unstyled mb-2">
            {plan.parts.map((part) => (
              <li key={`${part.kind}:${part.acronym}`} className="d-flex align-items-center gap-2 py-1" data-testid="plan-part">
                <span className="text-secondary small">{part.kind === "app" ? "App" : "Pipeline"}</span>
                <span>{part.title}</span>
                <span className={`badge ${STATUS[part.status].badge} ms-auto`}>{STATUS[part.status].label}</span>
              </li>
            ))}
          </ul>
        )}
        {plan.estimate && (
          <div className="small text-secondary mb-2" data-testid="plan-estimate">
            About ${plan.estimate.lowUsd.toFixed(2)} to ${plan.estimate.highUsd.toFixed(2)} to build{" "}
            {plan.estimate.parts === 1 ? "the part" : `the ${plan.estimate.parts} parts`} still planned (a rough estimate).
          </div>
        )}
        <button type="button" className="btn btn-link px-0" onClick={() => setOpen(!open)} data-testid="plan-toggle">
          {open ? "Less" : "The whole plan"}
        </button>
        {open && (
          <div className="mt-2">
            <PlanBody plan={plan.plan} summary={false} />
          </div>
        )}
      </div>
    </div>
  );
}

function PlanBody({ plan, summary = true }: Readonly<{ plan: BuilderPlan; summary?: boolean }>) {
  return (
    <div className="d-flex flex-column gap-3">
      {summary && <div>{plan.summary}</div>}
      {plan.app && (
        <div data-testid="plan-app">
          <div className="fw-bold mb-1">The App: {plan.app.title}</div>
          <ul className="mb-0 ps-3">
            {plan.app.types.map((type) => (
              <li key={type.acronym}>
                <strong>{type.title}</strong>: {type.about}
                {type.fields.length > 0 && <div className="small text-secondary">{type.fields.join("; ")}</div>}
              </li>
            ))}
          </ul>
          {plan.app.pages.length > 0 && <div className="small mt-1">Pages: {plan.app.pages.join("; ")}</div>}
        </div>
      )}
      {plan.pipelines.length > 0 && (
        <div data-testid="plan-pipelines">
          <div className="fw-bold mb-1">{plan.pipelines.length === 1 ? "Its pipeline" : "Its pipelines"}</div>
          <ul className="mb-0 ps-3">
            {plan.pipelines.map((p) => (
              <li key={p.acronym}>
                <strong>{p.title}</strong> ({p.trigger}): {p.does}
                {p.waitsForMe && <div className="small">Waits for you: {p.waitsForMe}</div>}
                {p.sends && <div className="small">Sends: {p.sends}</div>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Lines title="What changes" lines={plan.changes} testId="plan-changes" />
      {/* M72-T6: what it changes is compared with these. */}
      {plan.touches && plan.touches.length > 0 && (
        <div data-testid="plan-touches">
          <div className="fw-bold mb-1">Only here</div>
          <ul className="small mb-0 ps-3">
            {plan.touches.map((t) => (
              <li key={t.part}>
                {touchedTitle(plan, t.part)}:{" "}
                {t.at.map((at) => (
                  <code key={at} className="me-1 text-break">
                    {at}
                  </code>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Lines title="What stays as it is" lines={plan.keeps} testId="plan-keeps" />
      <Lines title="You set up after saving" lines={plan.setup} testId="plan-setup" />
      {/* M72-T8: what carries over of the chat's earlier messages. */}
      <Lines title="Decided" lines={plan.decisions ?? []} testId="plan-decisions" />
      {plan.cannot.length > 0 && (
        <div className="alert alert-warning mb-0" data-testid="plan-cannot">
          <Lines title="What Storm can't do of this" lines={plan.cannot} />
        </div>
      )}
    </div>
  );
}

/**
 * M74-T7c: a part the plan touches, by its acronym (another App's pipeline: app/pipeline), shown by its title when the
 * plan names it, else as written.
 */
function touchedTitle(plan: BuilderPlan, part: string): string {
  const acronym = part.slice(part.indexOf("/") + 1).trim();
  const named = part.includes("/") ? plan.pipelines : [...(plan.app ? [plan.app] : []), ...plan.pipelines];
  return named.find((p) => p.acronym === acronym)?.title ?? part;
}

function Lines({ title, lines, testId }: Readonly<{ title: string; lines: string[]; testId?: string }>) {
  if (lines.length === 0) return null;
  return (
    <div data-testid={testId}>
      <div className="fw-bold mb-1">{title}</div>
      <ul className="mb-0 ps-3">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}
