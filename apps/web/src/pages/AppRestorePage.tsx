import type { RestorePreviewView, RestoreRequest } from "@realentity/storm-shared";
import { IconHistory } from "@tabler/icons-react";
import { useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { DataIssues } from "../components/DataIssues";
import { Empty, ErrorAlert, Loading, PageHeader } from "../components/ui";
import { api } from "../lib/endpoints";
import { formatDateTime } from "../lib/format";
import { useAction, useLoad } from "../lib/use-load";

const PAGE = 20;
/** In the address, a version of the App from before there were save points: "v3"; else a save point's id. */
const VERSION = /^v(\d+)$/;

function requestOf(point: string): RestoreRequest {
  const version = VERSION.exec(point)?.[1];
  return version ? { version: Number(version) } : { savePointId: point };
}

/** M72-T7: the saves an App can be restored to, the latest first. */
export function AppRestoreListPage() {
  const { appId = "" } = useParams();
  const [offset, setOffset] = useState(0);
  const app = useLoad(() => api.apps.get(appId), [appId]);
  const list = useLoad(() => api.apps.restorePoints(appId, { offset, limit: PAGE }), [appId, offset]);
  return (
    <>
      <PageHeader pretitle={<Link to={`/apps/${appId}`}>{app.data?.name ?? "App"}</Link>} title="Restore an earlier version" />
      <p className="text-secondary">Choose a save to see what restoring it would change.</p>
      <ErrorAlert error={app.error ?? list.error} />
      {!list.data && !list.error && <Loading />}
      {list.data && (
        <div className="card">
          {list.data.points.length === 0 && <Empty>No saves yet.</Empty>}
          <div className="list-group list-group-flush" data-testid="restore-points">
            {list.data.points.map((point) => (
              <Link
                key={point.savePointId ?? `v${point.version}`}
                to={`/apps/${appId}/restore/${point.savePointId ?? `v${point.version}`}`}
                className="list-group-item list-group-item-action"
                data-testid="restore-point"
              >
                <div className="d-flex flex-wrap gap-2">
                  <strong>{formatDateTime(point.dateCreated)}</strong>
                  <span className="badge bg-secondary-lt">App v{point.version}</span>
                  {!point.savePointId && <span className="badge bg-yellow-lt">App only</span>}
                </div>
                <div className="small text-secondary text-pre-line">{point.changes.join("\n")}</div>
              </Link>
            ))}
          </div>
          {list.data.total > PAGE && (
            <div className="card-footer d-flex gap-2 align-items-center">
              <button type="button" className="btn btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                Previous
              </button>
              <span className="text-secondary small">
                {offset + 1}–{Math.min(offset + PAGE, list.data.total)} of {list.data.total}
              </span>
              <button type="button" className="btn btn-sm" disabled={offset + PAGE >= list.data.total} onClick={() => setOffset(offset + PAGE)}>
                Next
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

/** M72-T7: what restoring one of them would change, and what it wouldn't, before it is opened as a draft. */
export function AppRestorePage() {
  const { appId = "", point = "" } = useParams();
  const navigate = useNavigate();
  const app = useLoad(() => api.apps.get(appId), [appId]);
  const preview = useLoad(() => api.apps.restorePreview(appId, requestOf(point)), [appId, point]);
  const action = useAction();
  const { data } = preview;
  const nothing = data?.app.length === 0 && data.pipelines.length === 0;

  const open = async () => {
    const opened = await action.run(() => api.apps.restore(appId, requestOf(point)), preview.reload);
    if (opened) void navigate(`/apps/${appId}/edit?draft=${opened.draftId}`);
  };

  return (
    <>
      <PageHeader
        pretitle={
          <>
            <Link to={`/apps/${appId}`}>{app.data?.name ?? "App"}</Link> / <Link to={`/apps/${appId}/restore`}>Restore</Link>
          </>
        }
        title={data ? `Save of ${formatDateTime(data.dateCreated)}, App v${data.version}` : "Restore"}
        actions={
          <button
            type="button"
            className="btn btn-primary"
            disabled={!data || nothing || data.openDraftId !== null || action.busy}
            onClick={() => void open()}
            data-testid="restore-open"
          >
            <IconHistory size={18} className="me-1" />
            Open as a draft
          </button>
        }
      />
      <ErrorAlert error={action.error ?? preview.error ?? app.error} />
      {!data && !preview.error && <Loading />}
      {data && (
        <>
          {data.openDraftId && (
            <div className="alert alert-warning" data-testid="restore-open-draft">
              This App has an open draft.{" "}
              <Link to={`/apps/${appId}/edit?draft=${data.openDraftId}`}>Open it</Link> to save it, or discard it on the{" "}
              <Link to="/apps">Apps page</Link>, first.
            </div>
          )}
          {nothing && (
            <div className="alert alert-info" data-testid="restore-nothing">
              Nothing to restore: what can be restored is as it is now.
            </div>
          )}
          <Preview preview={data} />
        </>
      )}
    </>
  );
}

function Preview({ preview }: Readonly<{ preview: RestorePreviewView }>) {
  const { savePointId, app, data, pipelines, deleted, moved, newer, others } = preview;
  return (
    <div className="row g-3">
      <div className="col-lg-6">
        <Section title="Changes" testId="restore-changes">
          <h4 className="mb-1">The App</h4>
          <Lines lines={app} none="Stays as it is." />
          {savePointId && pipelines.length === 0 && <p className="mb-0">Its pipelines stay as they are.</p>}
          {pipelines.map((p) => (
            <div key={p.name} data-testid="restore-pipeline">
              <h4 className="mb-1">{p.name}</h4>
              <Lines lines={p.changes} none="" />
            </div>
          ))}
        </Section>
      </div>
      <div className="col-lg-6 d-flex flex-column gap-3">
        {!savePointId && (
          <div className="alert alert-warning mb-0" data-testid="restore-app-only">
            <strong>Only the App can be restored.</strong> Storm didn't record which versions of its pipelines went with this version. They stay as
            they are.
          </div>
        )}
        <DataIssues issues={data} testId="restore-data-issues" />
        {others.length > 0 && (
          <div className="alert alert-warning mb-0" data-testid="restore-others">
            <Lines lines={others} none="" />
          </div>
        )}
        {deleted.length + moved.length + newer.length > 0 && (
          <Section title="Pipelines not restored" testId="restore-left">
            <ul className="mb-0 ps-3">
              {deleted.map((name) => (
                <li key={`deleted ${name}`}>{name}: deleted, so it can't be restored</li>
              ))}
              {moved.map(({ name, app: now }) => (
                <li key={`moved ${name}`}>
                  {name}: {now ? `now in "${now}"` : "no longer in any App"}, and stays there
                </li>
              ))}
              {newer.map((name) => (
                <li key={`newer ${name}`}>{name}: not in this save, and stays as it is</li>
              ))}
            </ul>
          </Section>
        )}
        <Section title="Before you restore" testId="restore-notes">
          <ul className="mb-0 ps-3">
            <li>
              <strong>Deleted data doesn't come back.</strong> Only a database backup can bring it back. Items that are still there keep their values.
            </li>
            <li>It opens as a draft. Nothing is saved until you choose Save all.</li>
            <li>If the saved data doesn't allow it, such as when it removes a field that has data now, Save all refuses it and saves nothing.</li>
            <li>If it would break a pipeline that isn't restored, Save all refuses it and saves nothing.</li>
            <li>Current names stay, and pipelines stay on or off.</li>
            <li>What the App and its pipelines need, and links to other Apps, may have to be set up again.</li>
            <li>A restored pipeline that could act without asking must be allowed to again.</li>
          </ul>
        </Section>
      </div>
    </div>
  );
}

function Section({ title, testId, children }: Readonly<{ title: string; testId: string; children: ReactNode }>) {
  return (
    <div className="card" data-testid={testId}>
      <div className="card-header">
        <h3 className="card-title">{title}</h3>
      </div>
      <div className="card-body">{children}</div>
    </div>
  );
}

function Lines({ lines, none }: Readonly<{ lines: readonly string[]; none: string }>) {
  if (lines.length === 0) return none ? <p>{none}</p> : null;
  return (
    <ul className="ps-3">
      {lines.map((line, i) => (
        <li key={`${i} ${line}`}>{line}</li>
      ))}
    </ul>
  );
}
