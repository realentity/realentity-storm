import { IconExternalLink, IconPencil } from "@tabler/icons-react";
import { Link, useParams } from "react-router-dom";
import { PipelineLinks, UsedByLinks } from "../components/DataParts";
import { TypeListCard } from "../components/TypeList";
import { ErrorAlert, Loading, PageHeader } from "../components/ui";
import { fieldKind, fieldMarks } from "../lib/data-fields";
import { api } from "../lib/endpoints";
import { useTypeList } from "../lib/type-list";
import { useLoad } from "../lib/use-load";

/**
 * M68-T2: one type of one of my Apps: its fields, the Apps that use it, the pipelines that touch it, and its items as
 * its App's list shows them (search, filters), read-only: no add, buttons or moves. A row opens the item in its App.
 */
export function DataTypePage() {
  const { appId = "", type = "" } = useParams();
  const data = useLoad(() => api.data.types(), [appId, type]);
  const view = useTypeList(appId, type);
  if (!data.data) return data.error ? <ErrorAlert error={data.error} /> : <Loading />;
  const app = data.data.apps.find((a) => a.appId === appId);
  const found = app?.types.find((t) => t.type === type);
  if (!app || !found) return <ErrorAlert error={new Error("No such type among your Apps")} />;

  return (
    <>
      <PageHeader
        pretitle={
          <>
            <Link to="/data">Data</Link> › {app.app}
          </>
        }
        title={found.title}
        actions={
          <>
            <Link to={`/a/${appId}/${encodeURIComponent(type)}`} className="btn" data-testid="data-open-in-app">
              <IconExternalLink size={18} className="me-1" />
              Open in {app.app}
            </Link>
            <Link to={`/apps/${appId}/edit`} className="btn" data-testid="data-design">
              <IconPencil size={18} className="me-1" />
              Change the type in the designer
            </Link>
          </>
        }
      />
      <div className="row g-3 mb-3">
        <div className="col-lg-6">
          <div className="card h-100">
            <div className="card-header">
              <h3 className="card-title">Fields</h3>
            </div>
            <div className="table-responsive">
              <table className="table table-sm table-vcenter card-table">
                <tbody>
                  {found.fields.map((f) => (
                    <tr key={f.name} data-testid="data-field-row">
                      <td>
                        <code>{f.name}</code>
                        {f.label && <span className="text-secondary ms-2">{f.label}</span>}
                      </td>
                      <td>{fieldKind(f)}</td>
                      <td className="text-secondary small">{fieldMarks(f).join(", ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        <div className="col-lg-6">
          <div className="card h-100">
            <div className="card-body">
              <div className="mb-3">
                <div className="subheader mb-1">Used by</div>
                <UsedByLinks usedBy={found.usedBy} />
              </div>
              <div>
                <div className="subheader mb-1">Pipelines</div>
                <PipelineLinks pipelines={found.pipelines} />
              </div>
            </div>
          </div>
        </div>
      </div>
      {view.list.error && !view.list.data ? (
        <ErrorAlert error={view.list.error} />
      ) : (
        <TypeListCard view={view} rowLink={(row) => `/a/${appId}/${encodeURIComponent(type)}/${encodeURIComponent(row.key)}`} />
      )}
    </>
  );
}
