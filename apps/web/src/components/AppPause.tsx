import { type AppDetailView, type AppPausedView } from "@realentity/storm-shared";
import { IconPlayerPause, IconPlayerPlay } from "@tabler/icons-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "react-toastify";
import { api } from "../lib/endpoints";
import { formatDateTime } from "../lib/format";
import { useAction } from "../lib/use-load";
import { ErrorAlert, Modal } from "./ui";

/**
 * M72-T7e: pauses an App, after saying what that does, or resumes it. Resuming turns on no pipeline: each stays as it
 * was.
 */
export function PauseButton({ app, onChange }: Readonly<{ app: Pick<AppDetailView, "appId" | "name" | "paused">; onChange: () => void }>) {
  const [asking, setAsking] = useState(false);
  const action = useAction();
  const set = async (paused: boolean) => {
    const changed = await action.run(() => api.apps.pause(app.appId, paused));
    if (!changed) return;
    setAsking(false);
    onChange();
    toast.success(paused ? `${app.name} is paused` : `${app.name} runs again: each pipeline is on or off as it was`);
  };
  if (app.paused) {
    return (
      <button type="button" className="btn" disabled={action.busy} onClick={() => void set(false)} data-testid="resume-app">
        <IconPlayerPlay size={18} className="me-1" />
        Resume
      </button>
    );
  }
  return (
    <>
      <button type="button" className="btn" onClick={() => setAsking(true)} data-testid="pause-app">
        <IconPlayerPause size={18} className="me-1" />
        Pause
      </button>
      {asking && (
        <Modal
          title={`Pause ${app.name}?`}
          onClose={() => (setAsking(false), action.clearError())}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setAsking(false)}>
                Keep it running
              </button>
              <button type="button" className="btn btn-primary" disabled={action.busy} onClick={() => void set(true)} data-testid="confirm-pause">
                <IconPlayerPause size={18} className="me-1" />
                Pause
              </button>
            </>
          }
        >
          <ul className="mb-0" data-testid="pause-says">
            <li>
              No new run of its pipelines starts: not by a button, a schedule, an event, a webhook, Telegram or a{" "}
              <code>flow.later</code>. What would have started one is skipped, not kept: a webhook&apos;s sender is still told it was
              accepted, and a <code>flow.later</code> start that falls due is lost. Dry runs still work.
            </li>
            <li>Runs already going may finish, also after you approve them.</li>
            <li>Its data can&apos;t be changed on its pages. You can still edit and save the App and its pipelines.</li>
            <li>Resuming turns no pipeline on: each stays on or off as it was.</li>
          </ul>
          <ErrorAlert error={action.error} />
        </Modal>
      )}
    </>
  );
}

/** On the App's page while it is paused: since when, and its runs that aren't over, to finish or cancel. */
export function PausedNotice({ paused }: Readonly<{ paused: AppPausedView }>) {
  return (
    <div className="alert alert-info" data-testid="app-paused">
      <div className="fw-bold">
        Paused since {formatDateTime(paused.since)}: no new run starts, and its data can&apos;t be changed until it is resumed
      </div>
      {paused.runs.length === 0 ? (
        <div className="mt-1" data-testid="app-paused-runs">
          No run of it is going.
        </div>
      ) : (
        <div className="mt-2" data-testid="app-paused-runs">
          {paused.runs.length === 1 ? "1 run isn't over yet" : `${paused.runs.length} runs aren't over yet`}: each may finish, or you can cancel
          it on its page.
          <ul className="mb-0 mt-1">
            {paused.runs.map((r) => (
              <li key={r.runId}>
                <Link to={`/runs/${r.runId}`}>{r.pipeline}</Link> <span className="text-secondary">({runState(r.status, r.dryRun)}, started {formatDateTime(r.startedAt)})</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** On the App's other pages while it is paused. */
export function PausedBanner({ app, since }: Readonly<{ app: string; since: string }>) {
  return (
    <div className="alert alert-info mt-3 mb-0" data-testid="app-paused-banner">
      {app} is paused since {formatDateTime(since)}: its data can&apos;t be changed here until it is resumed.
    </div>
  );
}

function runState(status: string, dryRun: boolean): string {
  const state = status === "WAITING_FOR_USER" ? "waiting for you" : status.toLowerCase();
  return dryRun ? `a dry run, ${state}` : state;
}
