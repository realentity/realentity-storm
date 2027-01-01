import { groupByCategory, SYSTEM_APPS, type AppSummaryView } from "@realentity/storm-shared";
import { IconMessage, IconPlus } from "@tabler/icons-react";
import { Link } from "react-router-dom";
import { AppDrafts } from "../components/AppDrafts";
import { CategoryGroups } from "../components/CategoryGroups";
import { ExamplesGallery } from "../components/ExamplesGallery";
import { ImportYaml } from "../components/ImportYaml";
import { Empty, ErrorAlert, Loading, PageHeader } from "../components/ui";
import { api } from "../lib/endpoints";
import { useLoad } from "../lib/use-load";
import { VIEW_ICON } from "../lib/view";

/**
 * M30: the Apps, each with its types (and how many entities each keeps) and the pipelines that name it. M77-T2b: Storm's
 * own among them, each opening its own page. Row 54: by their categories, Storm's own last.
 */
export function AppsPage() {
  const apps = useLoad(() => api.apps.list(), []);
  return (
    <>
      <PageHeader
        title="Apps"
        actions={
          <div className="btn-list">
            <ImportYaml onImported={apps.reload} />
            {/* M72-T9: a new App from a sentence, in the builder's chat. */}
            <Link to="/builder" className="btn" data-testid="describe-app">
              <IconMessage size={18} className="me-1" />
              Describe a new App
            </Link>
            <Link to="/apps/new" className="btn btn-primary">
              <IconPlus size={18} className="me-1" />
              New App
            </Link>
          </div>
        }
      />
      <ErrorAlert error={apps.error} />
      {/* M72-T2: what was changed in a chat and not saved yet. */}
      <AppDrafts onChanged={apps.reload} />
      {!apps.data && !apps.error && <Loading />}
      {apps.data?.every((app) => app.system !== null) && <Empty>No Apps yet. An App groups data types and the pipelines that write, read and watch them.</Empty>}
      {apps.data && (
        <CategoryGroups
          groups={groupByCategory(
            apps.data.filter((app) => app.system === null),
            (app) => app.category,
          )}
          last={{ name: "Storm's own", items: apps.data.filter((app) => app.system !== null) }}
          page="apps"
          testId="app-group"
          render={(items) => <AppCards apps={items} />}
        />
      )}
      <ExamplesGallery apps={apps.data ?? []} onInstalled={apps.reload} />
    </>
  );
}

function AppCards({ apps }: Readonly<{ apps: AppSummaryView[] }>) {
  return (
    <div className="row row-cards">
      {apps.map((app) => {
        const Icon = VIEW_ICON[app.icon] ?? VIEW_ICON.list;
        return (
          <div key={app.appId} className="col-md-6 col-xl-4">
            <Link
              to={app.system ? SYSTEM_APPS[app.system].page : `/apps/${app.appId}`}
              className="card card-link h-100 text-reset text-decoration-none"
              data-testid="app-card"
            >
              <div className="card-body">
                <div className="d-flex align-items-center gap-2 mb-2">
                  <Icon size={22} />
                  <h3 className="card-title mb-0">{app.name}</h3>
                  {/* M77-T2b: Storm's own has no version: it isn't edited. */}
                  <span className="badge bg-secondary-lt ms-auto">{app.system ? "Storm's" : `v${app.version}`}</span>
                </div>
                <div className="text-secondary small">
                  {app.system ? SYSTEM_APPS[app.system].description : app.types.map((t) => `${t.name} (${t.entities})`).join(", ")}
                </div>
                <div className="text-secondary small mt-1">
                  {app.pipelines.length === 0 ? "No pipelines yet" : app.pipelines.map((p) => p.name).join(", ")}
                </div>
              </div>
            </Link>
          </div>
        );
      })}
    </div>
  );
}
