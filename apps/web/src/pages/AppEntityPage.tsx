import { fieldOf, titleFromAcronym, type AppEntityView } from "@realentity/storm-shared";
import { IconTrash } from "@tabler/icons-react";
import { useState, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { toast } from "react-toastify";
import { AppHeader } from "../components/AppHeader";
import { EntityButtons } from "../components/EntityButtons";
import { EntityForm } from "../components/EntityForm";
import { EntityLink } from "../components/EntityLink";
import { RelatedList } from "../components/RelatedList";
import { SeriesChart } from "../components/SeriesChart";
import { ErrorAlert, Loading, Modal, PageHeader } from "../components/ui";
import { ViewValue } from "../components/ViewParts";
import { api } from "../lib/endpoints";
import { formatDateTime } from "../lib/format";
import { useAction, useLoad } from "../lib/use-load";
import { asText } from "../lib/view";

/**
 * M31: an entity's own page: its fields (in sections when its App says so) and its history as a chart. M32: its stage
 * with the moves the user may make, their fields on a form, its buttons; an entity of a type of mine can be deleted.
 * M45: the form shows what the entity holds, a field I set over a pipeline's can be reset, and an entity of a type
 * added by hand can be deleted.
 */
export function AppEntityPage() {
  const { appId = "", type = "", key = "" } = useParams();
  const navigate = useNavigate();
  const loaded = useLoad(
    () => api.apps.entity(appId, type, key),
    [appId, type, key],
    (signal) => signal.type === "run" && signal.status === "DONE",
  );
  const [shown, setShown] = useState<AppEntityView | null>(null);
  const [deleting, setDeleting] = useState(false);
  // M52: each save starts the form again: a replaced secret is *** before and after, so its values alone don't say so.
  const [saves, setSaves] = useState(0);
  // M56: one added on a related list: the others load again (a path added: its group shows).
  const [added, setAdded] = useState(0);
  const action = useAction();
  const data = shown?.row.key === loaded.data?.row.key && shown ? shown : loaded.data;
  if (!data) return loaded.error ? <ErrorAlert error={loaded.error} /> : <Loading />;
  const { page, row, history, list, stage, relatedSources } = data;
  const title = fieldOf(row, page.title);
  const shownTitle = title === undefined || title === null || title === "" ? row.key : asText(title);
  const listUrl = `/a/${appId}/${encodeURIComponent(type)}`;
  // M74-T4b2: a state as people read it; moves send its acronym.
  const stateTitle = (state: string) => page.stages?.titles[state] ?? titleFromAcronym(state);

  const save = async (values: Record<string, unknown>, done = "Saved") => {
    if (Object.keys(values).length === 0) return void toast.info("Nothing changed");
    const saved = await action.run(() => api.apps.saveValues(appId, type, key, values));
    if (saved) {
      setShown(saved);
      setSaves((n) => n + 1);
      toast.success(done);
    }
  };
  const formValues = Object.fromEntries(page.form.map((f) => [f.field, f.field in data.mine ? data.mine[f.field] : fieldOf(row, f.field)]));
  const move = async (to: string) => {
    const moved = await action.run(() => api.apps.move(appId, type, key, to));
    if (moved) setShown(moved);
  };
  const remove = async () => {
    const done = await action.run(async () => {
      // M55: the dialog said what points at it, so it goes although they do.
      await api.apps.remove(appId, type, key, data.referencedBy.length > 0);
      return true;
    });
    if (done) void navigate(listUrl);
  };

  return (
    <>
      <AppHeader
        appId={appId}
        appName={data.app}
        paused={data.paused}
        current={{ kind: "list", type }}
        trail={[{ label: list.label, to: listUrl }, { label: shownTitle }]}
      />
      <PageHeader
        title={shownTitle}
        actions={
          <>
            <EntityLink row={row} field={page.link} />
            <EntityButtons appId={appId} type={type} entityKey={key} actions={data.actions.map((i) => ({ index: i, ...page.actions[i] }))} />
            {page.remove && (
              <button type="button" className="btn btn-outline-danger" onClick={() => setDeleting(true)} data-testid="delete-entity">
                <IconTrash size={18} className="me-1" />
                Delete
              </button>
            )}
          </>
        }
      />
      <ErrorAlert error={action.error} />
      <div className="row g-3">
        <div className="col-lg-7 d-flex flex-column gap-3">
          {page.stages && stage && (
            <div className="card" data-testid="entity-stage">
              <div className="card-body d-flex flex-wrap align-items-center gap-2">
                <span className="text-secondary">{page.stages.label}</span>
                <span className="badge bg-blue-lt fs-4" data-testid="stage-value" data-state={stage.value ?? undefined}>
                  {stage.value === null ? "" : stateTitle(stage.value)}
                </span>
                {stage.moves.length > 0 && <span className="text-secondary ms-2">Move to</span>}
                {stage.moves.map((to) => (
                  <button key={to} type="button" className="btn btn-sm" disabled={action.busy} onClick={() => void move(to)} data-testid="stage-move" data-state={to}>
                    {stateTitle(to)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {page.sections.map((section, i) => (
            <div key={section.title ?? i} className="card">
              {section.title && (
                <div className="card-header">
                  <h3 className="card-title">{section.title}</h3>
                </div>
              )}
              <div className="card-body">
                <dl className="row mb-0" data-testid="entity-fields">
                  {section.fields.map((column) => (
                    <Field key={column.field} label={column.label}>
                      <ViewValue row={row} column={column} full />
                    </Field>
                  ))}
                </dl>
              </div>
            </div>
          ))}
          {/* M55: what points at it, each with its own list (and Add, with this one set). */}
          {page.related.map((related, i) => (
            <RelatedList
              key={`${related.type}:${related.by}`}
              appId={appId}
              related={related}
              sources={relatedSources[i]}
              of={row.key}
              changes={added}
              onAdded={() => {
                setAdded((n) => n + 1);
                // What points at it now, for the delete's warning.
                setShown(null);
                loaded.reload();
              }}
            />
          ))}
        </div>
        <div className="col-lg-5 d-flex flex-column gap-3">
          {page.form.length > 0 && (
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">{page.mine ? "Mine" : "Edit"}</h3>
              </div>
              <div className="card-body">
                <EntityForm
                  key={JSON.stringify([data.mine, data.written, saves])}
                  fields={page.form}
                  values={formValues}
                  changedOnly
                  written={data.written}
                  reset={(field) => void save({ [field]: null }, "Reset to what the pipeline wrote")}
                  upload={(field, file) => action.run(() => api.apps.upload(appId, type, field, file))}
                  appId={appId}
                  type={type}
                  submit={(values) => void save(values)}
                  busy={action.busy}
                  testId="entity-form"
                />
              </div>
            </div>
          )}
          {page.history && (
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">{page.history.label}</h3>
              </div>
              <div className="card-body">
                <SeriesChart
                  series={[{ id: row.key, label: page.history.label, points: history ?? [] }]}
                  stepped={page.history.stepped}
                  label={`${page.history.label} of ${asText(title ?? row.key)}`}
                  empty="Nothing kept yet."
                />
              </div>
            </div>
          )}
          <div className="card">
            <div className="card-body">
              <dl className="row mb-0 small">
                <Field label="First seen">{formatDateTime(row.firstSeenAt)}</Field>
                <Field label="Last seen">{formatDateTime(row.lastSeenAt)}</Field>
                {row.removedAt && <Field label="Removed">{formatDateTime(row.removedAt)}</Field>}
                {stage &&
                  page.stages?.states
                    .filter((s) => stage.dates[s])
                    .map((s) => (
                      <Field key={s} label={stateTitle(s)}>
                        {formatDateTime(stage.dates[s])}
                      </Field>
                    ))}
                <Field label="Key">
                  <code className="text-break">{row.key}</code>
                </Field>
              </dl>
            </div>
          </div>
        </div>
      </div>
      {deleting && (
        <Modal
          title={`Delete this ${page.typeTitle}?`}
          onClose={() => setDeleting(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setDeleting(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn-danger" onClick={() => void remove()} data-testid="confirm-delete">
                Delete
              </button>
            </>
          }
        >
          It goes from {list.label}; pipelines that read it won&apos;t see it any more.
          {data.referencedBy.length > 0 && (
            <div className="alert alert-warning mt-3 mb-0" data-testid="delete-referenced">
              {data.referencedBy.map((r) => `${r.count} ${r.count === 1 ? r.type : r.label}`).join(" and ")} point at it: they keep its
              name, and it points at nothing then.
            </div>
          )}
        </Modal>
      )}
    </>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="col-4 text-secondary fw-normal">{label}</dt>
      <dd className="col-8 text-break">{children}</dd>
    </>
  );
}
