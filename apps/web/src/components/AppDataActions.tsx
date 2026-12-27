import { fieldLabel, stateTitles, typeTitle, type AppDetailView, type DataAction, type DataActionPreview } from "@realentity/storm-shared";
import { useState } from "react";
import { toast } from "react-toastify";
import { fileSize } from "../lib/email-payload";
import { api } from "../lib/endpoints";
import { formatDateTime } from "../lib/format";
import { useAction } from "../lib/use-load";
import { ErrorAlert } from "./ui";

const KINDS: { kind: DataAction["kind"]; label: string }[] = [
  { kind: "deleteField", label: "Delete a field's values" },
  { kind: "deleteItems", label: "Delete a type's items" },
  { kind: "deleteStages", label: "Delete a type's stage data" },
  { kind: "moveStage", label: "Move items to another stage" },
  { kind: "copyField", label: "Copy a field to another" },
];

const NONE = "";

/**
 * M72-T7e: the user's actions on a paused App's data, never on the App: looked at first, nothing changed, then done
 * after a yes to exactly that. Its history below, which never says a value. A copy goes to a field the App has already.
 */
export function AppDataActions({ app, onDone }: Readonly<{ app: AppDetailView; onDone: () => void }>) {
  const types = Object.keys(app.definition.types);
  const [kind, setKind] = useState<DataAction["kind"]>("deleteField");
  const [type, setType] = useState(types[0] ?? "");
  const [field, setField] = useState("");
  const [from, setFrom] = useState(NONE);
  const [to, setTo] = useState("");
  const [copyTo, setCopyTo] = useState("");
  const [preview, setPreview] = useState<{ action: DataAction; seen: DataActionPreview }>();
  const looker = useAction();
  const doer = useAction();
  const definition = app.definition.types[type];
  const fields = definition ? Object.keys(definition.fields).filter((f) => f !== definition.key && f !== definition.stages?.field) : [];
  const states = definition?.stages?.states ?? [];
  // M74-T4b2: types, fields and states as people read them; what is sent, their acronyms.
  const stateTitle: Record<string, string> = definition?.stages ? stateTitles(definition.stages) : {};

  const action = (): DataAction | null => {
    if (!type) return null;
    if (kind === "deleteField") return field ? { kind, type, field } : null;
    if (kind === "moveStage") return to ? { kind, type, from: from === NONE ? null : from, to } : null;
    if (kind === "copyField") return field && copyTo ? { kind, type, from: field, to: copyTo } : null;
    return { kind, type };
  };
  const reset = () => (setPreview(undefined), looker.clearError(), doer.clearError());
  const look = async () => {
    const asked = action();
    if (!asked) return;
    const seen = await looker.run(() => api.apps.previewData(app.appId, asked));
    if (seen) setPreview({ action: asked, seen });
  };
  const run = async () => {
    if (!preview) return;
    const done = await doer.run(() => api.apps.runData(app.appId, preview.action, preview.seen.counts));
    if (!done) return;
    toast.success(`Done: ${done.target}`);
    if (preview.action.kind === "deleteField" && Object.hasOwn(app.definition.types[preview.action.type]?.fields ?? {}, preview.action.field)) {
      toast.info(`${preview.action.type}.${preview.action.field} is empty now: remove it from the App when you edit it`);
    }
    setPreview(undefined);
    onDone();
  };

  return (
    <div className="card mb-3" data-testid="data-actions">
      <div className="card-header">
        <h3 className="card-title">Change its data</h3>
      </div>
      <div className="card-body">
        {!app.paused ? (
          <p className="text-secondary mb-0" data-testid="data-actions-paused-first">
            Pause the App to delete its data, or to move its items to another stage. The App itself doesn&apos;t change.
          </p>
        ) : (
          <>
            <div className="row g-2 align-items-end">
              <div className="col-md-3">
                <label className="form-label" htmlFor="data-kind">
                  What
                </label>
                <select id="data-kind" className="form-select" value={kind} onChange={(e) => (setKind(e.target.value as DataAction["kind"]), reset())} data-testid="data-kind">
                  {KINDS.map((k) => (
                    <option key={k.kind} value={k.kind}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="col-md-2">
                <label className="form-label" htmlFor="data-type">
                  Type
                </label>
                <select id="data-type" className="form-select" value={type} onChange={(e) => (setType(e.target.value), setField(""), setTo(""), setCopyTo(""), setFrom(NONE), reset())} data-testid="data-type">
                  {types.map((t) => (
                    <option key={t} value={t}>
                      {typeTitle(app.definition.types[t], t)}
                    </option>
                  ))}
                </select>
              </div>
              {(kind === "deleteField" || kind === "copyField") && (
                <div className="col-md-3">
                  <label className="form-label" htmlFor="data-field">
                    {kind === "copyField" ? "From" : "Field"}
                  </label>
                  <select id="data-field" className="form-select" value={field} onChange={(e) => (setField(e.target.value), reset())} data-testid="data-field">
                    <option value="">Choose…</option>
                    {fields.map((f) => (
                      <option key={f} value={f}>
                        {fieldLabel(definition, f)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {kind === "copyField" && (
                <div className="col-md-3">
                  <label className="form-label" htmlFor="data-copy-to">
                    To
                  </label>
                  <select id="data-copy-to" className="form-select" value={copyTo} onChange={(e) => (setCopyTo(e.target.value), reset())} data-testid="data-copy-to">
                    <option value="">Choose…</option>
                    {fields
                      .filter((f) => f !== field)
                      .map((f) => (
                        <option key={f} value={f}>
                          {fieldLabel(definition, f)}
                        </option>
                      ))}
                  </select>
                </div>
              )}
              {kind === "moveStage" && (
                <>
                  <div className="col-md-2">
                    <label className="form-label" htmlFor="data-from">
                      From
                    </label>
                    <select id="data-from" className="form-select" value={from} onChange={(e) => (setFrom(e.target.value), reset())} data-testid="data-from">
                      <option value={NONE}>No stage of their own</option>
                      {states.map((s) => (
                        <option key={s} value={s}>
                          {stateTitle[s] ?? s}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="col-md-2">
                    <label className="form-label" htmlFor="data-to">
                      To
                    </label>
                    <select id="data-to" className="form-select" value={to} onChange={(e) => (setTo(e.target.value), reset())} data-testid="data-to">
                      <option value="">Choose…</option>
                      {states.map((s) => (
                        <option key={s} value={s}>
                          {stateTitle[s] ?? s}
                        </option>
                      ))}
                    </select>
                  </div>
                </>
              )}
              <div className="col-auto">
                <button type="button" className="btn" disabled={!action() || looker.busy} onClick={() => void look()} data-testid="data-look">
                  Look first
                </button>
              </div>
            </div>
            <ErrorAlert error={looker.error} />
            {preview && <Preview action={preview.action} seen={preview.seen} busy={doer.busy} onRun={() => void run()} />}
            <ErrorAlert error={doer.error} />
          </>
        )}
        {app.dataActions.length > 0 && (
          <table className="table table-sm mt-3 mb-0" data-testid="data-history">
            <thead>
              <tr>
                <th>When</th>
                <th>What</th>
                <th>Items</th>
                <th>Values</th>
                <th>Files</th>
                <th>Skipped</th>
              </tr>
            </thead>
            <tbody>
              {app.dataActions.map((a) => (
                <tr key={`${a.dateCreated}:${a.target}`}>
                  <td>{formatDateTime(a.dateCreated)}</td>
                  <td>
                    {KINDS.find((k) => k.kind === a.kind)?.label}: {a.target}
                  </td>
                  <td>{a.counts.items}</td>
                  <td>{a.counts.values}</td>
                  <td>{a.counts.files}</td>
                  <td>{a.counts.skipped ?? 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function Preview({ action, seen, busy, onRun }: Readonly<{ action: DataAction; seen: DataActionPreview; busy: boolean; onRun: () => void }>) {
  const { items, values, files, skipped } = seen.counts;
  const moving = action.kind === "moveStage";
  const copying = action.kind === "copyField";
  const said = (() => {
    if (moving) return `${count(items, "item")} move to ${action.to}`;
    if (copying) return `${count(values, "value")} in ${count(items, "item")}, and ${count(files, "file")}, are copied; ${skipped} skipped`;
    if (action.kind === "deleteItems") return `${count(items, "item")} and ${count(files, "file")} are deleted`;
    return `${count(values, "value")} in ${count(items, "item")}, and ${count(files, "file")}, are deleted`;
  })();
  return (
    <div className="mt-3" data-testid="data-preview">
      <div className="fw-bold">
        {seen.target}: {said}
      </div>
      {!moving && !copying && <div className="text-secondary">Only a database backup brings them back. No pipeline is told.</div>}
      {copying && (
        <div className="text-secondary">
          The source stays as it is. An item whose target has a value already is skipped, so it can be run again. No pipeline is told.
          {seen.bytes > 0 && ` The copies of files take ${fileSize(seen.bytes)}.`}
        </div>
      )}
      {seen.skipped.length > 0 && (
        <div className="mt-2" data-testid="data-skipped">
          Skipped{skipped > seen.skipped.length ? ` (the first ${seen.skipped.length} of ${skipped})` : ""}:
          <ul className="mb-0">
            {seen.skipped.map((s) => (
              <li key={s.key}>
                {s.key}: {s.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {seen.refusals.length > 0 && (
        <div className="alert alert-danger mt-2 mb-0" data-testid="data-refusals">
          It can&apos;t be done now:
          <ul className="mb-0">
            {seen.refusals.map((r) => (
              <li key={`${r.path}:${r.message}`}>{r.path ? `${r.path}: ${r.message}` : r.message}</li>
            ))}
          </ul>
        </div>
      )}
      {seen.mentions.length > 0 && (
        <div className="alert alert-warning mt-2 mb-0" data-testid="data-mentions">
          These pipelines name it where Storm can&apos;t check how (an expression, an LLM&apos;s fields), so they may still read or write it:{" "}
          <strong>{seen.mentions.join(", ")}</strong>. Check them before you delete it.
        </div>
      )}
      {seen.refusals.length === 0 && (
        <button type="button" className={`btn mt-2 ${moving || copying ? "btn-primary" : "btn-danger"}`} disabled={busy} onClick={onRun} data-testid="data-confirm">
          {moving ? "Move them" : copying ? "Copy them" : "Delete them"}
        </button>
      )}
    </div>
  );
}

function count(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`;
}
