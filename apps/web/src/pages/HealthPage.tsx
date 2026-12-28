import { type HealthCheckView } from "@realentity/storm-shared";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Empty, ErrorAlert, Loading, PageHeader } from "../components/ui";
import { api } from "../lib/endpoints";
import { useAction, useLoad } from "../lib/use-load";

/** M79-T3: how often the page asks while a Check now runs, and how long it waits for the worker. */
const POLL_MS = 2_000;
const WAIT_MS = 2 * 60_000;

const WORKER = { up: ["bg-green-lt", "running"], down: ["bg-red-lt", "down"], unknown: ["bg-secondary-lt", "not known yet"] } as const;

/**
 * M26: the server as Storm sees it: the worker, and what the backup, the restore test and the host's checks reported.
 * M79: and the worker's self-check: is Storm set up right, and can it reach what it needs?
 */
export function HealthPage() {
  const health = useLoad(() => api.health.get(), []);
  if (!health.data) return health.error ? <ErrorAlert error={health.error} /> : <Loading />;
  const { worker, checks, self } = health.data;
  const [badge, label] = WORKER[worker.state];
  return (
    <>
      <PageHeader title="Health" pretitle="Server" />
      <div className="card mb-3">
        <div className="card-body d-flex align-items-center gap-2">
          <strong>Worker</strong>
          <span className={`badge ${badge}`}>{label}</span>
          <span className="text-secondary small">{worker.lastSeenAt ? `last seen ${when(worker.lastSeenAt)}` : "never seen"}</span>
        </div>
      </div>
      <SelfCheck rows={self} reload={health.reload} />
      <h3 className="mb-2">The server's jobs</h3>
      {checks.length === 0 ? (
        <Empty>No reports yet. The nightly backup, the restore test and the host's health check report here once HEALTH_REPORT_TOKEN is set (docs/self-hosting.md, "Health reports").</Empty>
      ) : (
        <div className="card">
          <div className="table-responsive">
            <table className="table table-vcenter card-table">
              <thead>
                <tr>
                  <th>Check</th>
                  <th>State</th>
                  <th>Last report</th>
                  <th>Expected every</th>
                </tr>
              </thead>
              <tbody>
                {checks.map((check) => (
                  <Row key={check.name} check={check} />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

/** M79-T3: the self-check's rows, Check now, and where each thing is set up. */
function SelfCheck({ rows, reload }: { rows: HealthCheckView[]; reload: () => void }) {
  const action = useAction();
  const [requestedAt, setRequestedAt] = useState<string | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  const done = requestedAt !== null && rows.length > 0 && rows.every((row) => row.reportedAt >= requestedAt);

  // While a Check now runs: ask again every 2 s, until its rows are in or the worker didn't answer in 2 minutes.
  useEffect(() => {
    if (requestedAt === null || done) return;
    const poll = setInterval(reload, POLL_MS);
    const stop = setTimeout(() => {
      setGaveUp(true);
      setRequestedAt(null);
    }, WAIT_MS);
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
  }, [requestedAt, done, reload]);
  useEffect(() => {
    if (done) setRequestedAt(null);
  }, [done]);

  const checkNow = async () => {
    setGaveUp(false);
    const asked = await action.run(() => api.health.checkNow());
    if (asked) setRequestedAt(asked.requestedAt);
  };
  const checking = requestedAt !== null;
  const last = rows.map((row) => row.reportedAt).sort().at(-1);
  const failed = rows.filter((row) => row.problem).length;
  const warnings = rows.filter((row) => !row.problem && row.warning).length;

  return (
    <div className="card mb-3" data-testid="self-check">
      <div className="card-header">
        <div>
          <h3 className="card-title">Self-check</h3>
          <div className="text-secondary small">
            Is Storm set up right, and can it reach what it needs? Every 6 hours, when the worker starts, and now.{" "}
            {last ? `Last checked ${when(last)}` : "Not checked yet"}
            {rows.length > 0 && ` · ${failed} failed, ${warnings} worth a look`}
          </div>
        </div>
        <div className="card-actions">
          <button type="button" className="btn" disabled={checking || action.busy} onClick={() => void checkNow()} data-testid="check-now">
            {checking ? "Checking…" : "Check now"}
          </button>
        </div>
      </div>
      <ErrorAlert error={action.error} />
      {gaveUp && (
        <div className="alert alert-warning m-3" role="alert">
          The worker didn't check in 2 minutes: is it running? (the Worker line above, and ./docker/storm logs worker)
        </div>
      )}
      {rows.length === 0 ? (
        <Empty>No self-check yet: the worker checks when it starts. Check now asks it.</Empty>
      ) : (
        <div className="table-responsive">
          <table className="table table-vcenter card-table">
            <tbody>
              {rows.map((row) => (
                <SelfRow key={row.name} row={row} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function SelfRow({ row }: { row: HealthCheckView }) {
  const [badge, label] = row.stale
    ? ["bg-yellow-lt", "not checked"]
    : !row.ok
      ? ["bg-red-lt", "failed"]
      : row.warning
        ? ["bg-yellow-lt", "worth a look"]
        : ["bg-green-lt", "ok"];
  const place = placeOf(row.name);
  return (
    <tr data-testid="self-check-row">
      <td>
        <div>{row.name}</div>
        <div className="small text-secondary">{row.stale ? `Not checked since ${when(row.reportedAt)}: is the worker running?` : row.detail}</div>
        {!row.stale && row.advice && <div className="small">{row.advice}</div>}
      </td>
      <td>
        <span className={`badge ${badge}`}>{label}</span>
      </td>
      <td className="text-end">
        {place && (
          <Link to={place.to} className="btn btn-sm">
            {place.label}
          </Link>
        )}
      </td>
    </tr>
  );
}

/** Where a self-check's thing is set up, by the kind its row's name begins with. */
function placeOf(name: string): { to: string; label: string } | null {
  const kind = name.split(":")[0];
  switch (kind) {
    case "Model":
    case "Models":
      return { to: "/settings/ai", label: "Settings → AI" };
    case "Telegram":
      return { to: "/settings/telegram", label: "Settings → Telegram" };
    case "Google":
      return { to: "/settings/google", label: "Settings → Google" };
    case "Email":
      return { to: "/settings/email", label: "Settings → Email" };
    case "Database":
    case "Secrets":
      return { to: "/credentials", label: "Credentials" };
    case "Queue":
      return { to: "/history", label: "History" };
    case "Schedules":
      return { to: "/pipelines", label: "Pipelines" };
    default:
      return null;
  }
}

function Row({ check }: { check: HealthCheckView }) {
  const state = check.stale ? ["bg-yellow-lt", "no report"] : check.ok ? ["bg-green-lt", "ok"] : ["bg-red-lt", "problem"];
  return (
    <tr data-testid="health-check">
      <td>
        <div>{check.name}</div>
        {check.detail && <div className="small text-secondary">{check.detail}</div>}
      </td>
      <td>
        <span className={`badge ${state[0]}`}>{state[1]}</span>
      </td>
      <td className="text-nowrap">{when(check.reportedAt)}</td>
      <td className="text-secondary">{check.maxAgeHours >= 48 ? `${Math.round(check.maxAgeHours / 24)} days` : `${check.maxAgeHours} h`}</td>
    </tr>
  );
}

function when(at: string): string {
  return new Date(at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
