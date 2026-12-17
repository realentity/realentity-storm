import { titleFromAcronym } from "@realentity/storm-shared";
import { useState } from "react";
import { IconPlus } from "@tabler/icons-react";
import { useNavigate, useParams } from "react-router-dom";
import { AppHeader } from "../components/AppHeader";
import { ErrorAlert, Loading, Modal } from "../components/ui";
import { EntityButtons } from "../components/EntityButtons";
import { EntityForm } from "../components/EntityForm";
import { SeriesChart } from "../components/SeriesChart";
import { TypeListCard } from "../components/TypeList";
import { useTypeList } from "../lib/type-list";
import { api } from "../lib/endpoints";
import { useAction } from "../lib/use-load";

/** M31: a type's list, as its App's page says: tabs, filters, search, groups with totals, and its entities. */
export function AppListPage() {
  const { appId = "", type = "" } = useParams();
  const view = useTypeList(appId, type);
  const { list } = view;
  const [adding, setAdding] = useState(false);
  const adder = useAction();
  const mover = useAction();
  const navigate = useNavigate();
  if (!list.data) return list.error ? <ErrorAlert error={list.error} /> : <Loading />;
  const { page } = list.data;

  return (
    <>
      <AppHeader
        appId={appId}
        appName={list.data.app}
        paused={list.data.paused}
        current={{ kind: "list", type }}
        trail={[{ label: page.label }]}
        actions={
          <>
            <EntityButtons appId={appId} type={type} actions={page.actions.map((a, index) => ({ index, ...a }))} />
            {page.create && (
              <button type="button" className="btn btn-primary" onClick={() => setAdding(true)} data-testid="add-entity">
                <IconPlus size={18} className="me-1" />
                New {page.typeTitle}
              </button>
            )}
          </>
        }
      />
      {adding && page.create && (
        <Modal title={`New ${page.typeTitle}`} onClose={() => (setAdding(false), adder.clearError())}>
          <ErrorAlert error={adder.error} />
          <EntityForm
            fields={page.create}
            values={{}}
            appId={appId}
            type={type}
            busy={adder.busy}
            label="Add"
            testId="add-form"
            upload={(field, file) => adder.run(() => api.apps.upload(appId, type, field, file))}
            submit={(values) =>
              void adder
                .run(() => api.apps.add(appId, type, values))
                .then((added) => {
                  if (added) void navigate(`/a/${appId}/${encodeURIComponent(type)}/${encodeURIComponent(added.row.key)}`);
                })
            }
          />
        </Modal>
      )}
      {list.data.chart && page.chart && (
        <div className="card mb-3" data-testid="app-chart">
          <div className="card-header">
            <h3 className="card-title">{page.chart.label}</h3>
            {list.data.chart.more > 0 && (
              <span className="card-subtitle ms-2">
                the top {list.data.chart.series.length}; {list.data.chart.more} more
              </span>
            )}
          </div>
          <div className="card-body">
            <SeriesChart
              series={list.data.chart.series.map((s) => ({ id: s.key, label: s.label, points: s.points }))}
              stepped={page.chart.stepped}
              label={`${page.chart.label} of ${page.label}`}
              empty="Nothing kept yet."
            />
          </div>
        </div>
      )}
      <TypeListCard
        view={view}
        rowLink={(row) => `/a/${appId}/${encodeURIComponent(type)}/${encodeURIComponent(row.key)}`}
        moves={(row, to) => (
          <button
            type="button"
            className="btn btn-sm me-1"
            disabled={mover.busy}
            onClick={() => void mover.run(() => api.apps.move(appId, type, row.key, to)).then((moved) => moved && list.reload())}
            data-testid="row-move"
            data-state={to}
          >
            {page.moves?.titles[to] ?? titleFromAcronym(to)}
          </button>
        )}
      />
    </>
  );
}
