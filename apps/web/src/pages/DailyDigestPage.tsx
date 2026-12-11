import { Link } from "react-router-dom";
import { toast } from "react-toastify";
import { ErrorAlert, Loading, PageHeader } from "../components/ui";
import { api } from "../lib/endpoints";
import { useAction, useLoad } from "../lib/use-load";

/** examples/system/daily-digest/daily-digest.yaml, read at build time like the Topics cards' pipelines. */
const FILES = import.meta.glob<string>("../../../../examples/system/daily-digest/daily-digest.yaml", {
  query: "?raw",
  import: "default",
  eager: true,
});
const DIGEST = FILES["../../../../examples/system/daily-digest/daily-digest.yaml"] ?? "";

/**
 * M77-T2b: the Daily digest App's page (one of Storm's own Apps). Its pipeline is the user's: Set up installs it, off;
 * it is tried, switched on, changed or deleted on its own page like any other, and deleted, Set up is offered again.
 */
export function DailyDigestPage() {
  const app = useLoad(() => api.apps.system("daily_digest"), []);
  const action = useAction();
  const setUp = async () => {
    if (await action.run(() => api.pipelines.create(DIGEST))) {
      toast.success("Daily digest set up: try it, then switch it on");
      app.reload();
    }
  };
  if (!app.data) return app.error ? <ErrorAlert error={app.error} /> : <Loading />;
  const { title, description, pipelines } = app.data;
  return (
    <>
      <PageHeader title={title} pretitle="Storm's own App" />
      <div className="card" data-testid="daily-digest">
        <div className="card-body">
          <p className="text-secondary">{description}</p>
          <ErrorAlert error={action.error} title="Not set up" />
          {pipelines.length === 0 ? (
            <button type="button" className="btn btn-primary" disabled={action.busy || !DIGEST} onClick={() => void setUp()}>
              Set up
            </button>
          ) : (
            <ul className="list-unstyled mb-0" data-testid="daily-digest-pipelines">
              {pipelines.map((p) => (
                <li key={p.pipelineId}>
                  <Link to={`/pipelines/${p.pipelineId}`}>{p.name}</Link>: {p.enabled ? "on" : "off"}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </>
  );
}
