import { READ_FAILURE_TITLES, type OutsideSystemKind, type OutsideSystemView } from "@realentity/storm-shared";
import { IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import { Fragment, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/endpoints";
import { formatDateTime } from "../lib/format";
import { useLoad } from "../lib/use-load";
import { ErrorAlert, Loading } from "./ui";

const KIND: Record<OutsideSystemKind, string> = { api: "API", database: "Database", mail: "Mail server", google: "Google", telegram: "Telegram" };

/**
 * M75-T4: Settings → Outside systems, read only: each API, database, mail server, Google and Telegram the steps
 * reached in the last 30 days, from the outside requests' log: the Apps and pipelines that use it, what it is reached
 * with, when it last worked, its last failure and its failures this week. A system opened: its latest requests.
 */
export function OutsideSystemsCard() {
  const systems = useLoad(() => api.outsideSystems.list(), []);
  const [open, setOpen] = useState<string | null>(null);
  if (!systems.data) return systems.error ? <ErrorAlert error={systems.error} /> : <Loading />;
  return (
    <div className="card" data-testid="outside-systems">
      <div className="card-header">
        <h3 className="card-title">Outside systems</h3>
      </div>
      <div className="card-body py-2 small text-secondary">
        What your pipelines&apos; steps reach outside Storm (an API, a database, a mail server, Google, Telegram) in the last
        30 days: who uses each, with what, and whether it works. Never a secret: an address without its query.
      </div>
      {systems.data.length === 0 ? (
        <div className="card-body text-secondary" data-testid="no-outside-systems">
          None yet: a pipeline that reads an API or a database, or sends mail, shows here once it has run.
        </div>
      ) : (
        <div className="table-responsive">
          <table className="table table-vcenter card-table">
            <thead>
              <tr>
                <th>System</th>
                <th>Used by</th>
                <th>Reached with</th>
                <th>Last worked</th>
                <th>Last failure</th>
                <th className="text-end">Failures, 7 days</th>
              </tr>
            </thead>
            <tbody>
              {systems.data.map((system) => (
                <Fragment key={system.connection}>
                  <SystemRow system={system} open={open === system.connection} onToggle={() => setOpen(open === system.connection ? null : system.connection)} />
                  {open === system.connection && (
                    <tr>
                      <td colSpan={6} className="bg-body-tertiary">
                        <Requests connection={system.connection} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function SystemRow({ system, open, onToggle }: Readonly<{ system: OutsideSystemView; open: boolean; onToggle: () => void }>) {
  const failure = system.lastFailure;
  return (
    <tr className="cursor-pointer" onClick={onToggle} data-testid="outside-system" data-connection={system.connection}>
      <td>
        <div className="d-flex align-items-center gap-1">
          {open ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
          <span className="font-monospace">{system.connection}</span>
        </div>
        <div className="small text-secondary">
          {KIND[system.kind]} · {system.requests} request{system.requests === 1 ? "" : "s"}
        </div>
      </td>
      <td className="small" data-testid="outside-used-by">
        {system.apps.map((a) => (
          <div key={a.id}>
            <Link to={`/apps/${a.id}`} onClick={(e) => e.stopPropagation()}>
              {a.title}
            </Link>
          </div>
        ))}
        {system.pipelines.map((p) => (
          <div key={p.id} className="text-secondary">
            <Link to={`/pipelines/${p.id}`} onClick={(e) => e.stopPropagation()}>
              {p.title}
            </Link>
          </div>
        ))}
      </td>
      <td className="small" data-testid="outside-using">
        {system.using.length === 0 ? (
          <span className="text-secondary">—</span>
        ) : (
          system.using.map((u) => <div key={u.ref}>{u.name ?? <span className="text-secondary">removed since</span>}</div>)
        )}
      </td>
      <td className="small text-nowrap" data-testid="outside-last-worked">
        {system.lastWorkedAt ? formatDateTime(system.lastWorkedAt) : <span className="text-danger">never, in 30 days</span>}
      </td>
      <td className="small" data-testid="outside-last-failure">
        {failure ? (
          <>
            {failure.kind && <span className="badge bg-red-lt me-1">{READ_FAILURE_TITLES[failure.kind]}</span>}
            {failure.status !== null && <span className="text-secondary me-1">{failure.status}</span>}
            <div className="text-nowrap">
              {failure.runId ? (
                <Link to={`/runs/${failure.runId}`} onClick={(e) => e.stopPropagation()}>
                  {formatDateTime(failure.at)}
                </Link>
              ) : (
                formatDateTime(failure.at)
              )}
            </div>
          </>
        ) : (
          <span className="text-secondary">none</span>
        )}
      </td>
      <td className={`text-end ${system.failures7d > 0 ? "text-danger fw-bold" : "text-secondary"}`} data-testid="outside-failures">
        {system.failures7d}
      </td>
    </tr>
  );
}

/** A system's latest requests, newest first. */
function Requests({ connection }: Readonly<{ connection: string }>) {
  const requests = useLoad(() => api.outsideSystems.requests(connection), [connection]);
  if (!requests.data) return requests.error ? <ErrorAlert error={requests.error} /> : <Loading />;
  return (
    <table className="table table-sm mb-0" data-testid="outside-requests">
      <thead>
        <tr>
          <th>When</th>
          <th>Request</th>
          <th>Status</th>
          <th className="text-end">Took</th>
          <th>By</th>
        </tr>
      </thead>
      <tbody>
        {requests.data.map((r) => (
          <tr key={r.requestId} data-testid="outside-request">
            <td className="text-nowrap small">
              {r.runId ? <Link to={`/runs/${r.runId}`}>{formatDateTime(r.at)}</Link> : formatDateTime(r.at)}
              {r.dryRun && <span className="badge bg-secondary-lt ms-1">dry run</span>}
            </td>
            <td className="font-monospace small">
              {r.method} {r.path || "/"}
            </td>
            <td className="small">
              {r.failureKind ? <span className="badge bg-red-lt me-1">{READ_FAILURE_TITLES[r.failureKind]}</span> : null}
              {r.status ?? (r.failureKind ? "" : "ok")}
            </td>
            <td className="text-end small text-secondary">{r.durationMs} ms</td>
            <td className="small">
              {r.pipeline ? <Link to={`/pipelines/${r.pipeline.id}`}>{r.pipeline.title}</Link> : <span className="text-secondary">a pipeline removed since</span>}
              {r.stepKey && <span className="text-secondary"> · {r.stepKey}</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
