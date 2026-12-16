import { Link } from "react-router-dom";
import { FieldBadges, PipelineLinks, UsedByLinks } from "../components/DataParts";
import { Empty, ErrorAlert, Loading, PageHeader } from "../components/ui";
import { api } from "../lib/endpoints";
import { useLoad } from "../lib/use-load";

/**
 * M68-T2: my data across my Apps: each App's types, how many items each has, its fields, the Apps that use it and the
 * pipelines that read, write or watch it. A type opens its items, read-only. It edits nothing.
 */
export function DataPage() {
  const data = useLoad(
    () => api.data.types(),
    [],
    (signal) => signal.type === "run" && (signal.status === "DONE" || signal.status === "FAILED"),
  );
  if (!data.data) return data.error ? <ErrorAlert error={data.error} /> : <Loading />;
  const { apps } = data.data;

  return (
    <>
      <PageHeader title="Data" pretitle="Every type of every App" />
      {apps.length === 0 && (
        <div className="card">
          <Empty>
            No App keeps data yet: <Link to="/apps">install or make one</Link>.
          </Empty>
        </div>
      )}
      {apps.map((app) => (
        <div key={app.appId} className="card mb-3" data-testid="data-app" data-app={app.acronym}>
          <div className="card-header">
            <h3 className="card-title">
              <Link to={`/apps/${app.appId}`}>{app.app}</Link>
            </h3>
          </div>
          {app.types.length === 0 ? (
            <Empty>No types.</Empty>
          ) : (
            <div className="table-responsive">
              <table className="table table-vcenter card-table">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th className="text-end">Items</th>
                    <th>Fields</th>
                    <th>Used by</th>
                    <th>Pipelines</th>
                  </tr>
                </thead>
                <tbody>
                  {app.types.map((t) => (
                    <tr key={t.type} data-testid="data-type" data-type={t.type}>
                      <td>
                        <Link to={`/data/${app.appId}/${encodeURIComponent(t.type)}`}>{t.title}</Link>
                        {t.mine && <span className="badge bg-blue-lt ms-2">mine</span>}
                      </td>
                      <td className="text-end" data-testid="data-count">
                        {t.count}
                      </td>
                      <td>
                        <FieldBadges fields={t.fields} />
                      </td>
                      <td>
                        <UsedByLinks usedBy={t.usedBy} />
                      </td>
                      <td>
                        <PipelineLinks pipelines={t.pipelines} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}
    </>
  );
}
