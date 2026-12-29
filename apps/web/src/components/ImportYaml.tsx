import { type BundleCheckView, type BundleItemView, type BundleMode, type BundleOutsideView } from "@realentity/storm-shared";
import { IconDownload, IconFileImport, IconUpload } from "@tabler/icons-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import { api } from "../lib/endpoints";
import { useAction } from "../lib/use-load";
import { ErrorAlert, Modal } from "./ui";

const ACTION: Record<BundleItemView["action"], { label: string; badge: string }> = {
  create: { label: "new", badge: "bg-green-lt" },
  update: { label: "next version", badge: "bg-blue-lt" },
  same: { label: "the same: left as it is", badge: "bg-secondary-lt" },
};

/**
 * M35-T5: "Import YAML": a file (or pasted text) holding an App and its pipelines, or pipelines alone, checked as a
 * whole first: what each would be (new, its next version with what changes, the same) and every problem with its line.
 * When some of it is here already, the user chooses: update it, or install a copy under free names. Import saves all of
 * it, App first, or nothing; an update that the saved data doesn't allow is a problem of its App (M72-T7e).
 */
export function ImportYaml({ onImported }: Readonly<{ onImported?: () => void }>) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn" onClick={() => setOpen(true)} data-testid="import-yaml">
        <IconFileImport size={18} className="me-1" />
        Import YAML
      </button>
      {open && <ImportDialog onClose={() => setOpen(false)} onImported={onImported} />}
    </>
  );
}

function ImportDialog({ onClose, onImported }: Readonly<{ onClose: () => void; onImported?: () => void }>) {
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const [mode, setMode] = useState<BundleMode>();
  // M74-T3: a copy's App's acronym as the user chose it; empty: the one proposed.
  const [acronym, setAcronym] = useState("");
  const chosen = mode === "copy" && acronym.trim() ? acronym.trim() : undefined;
  const [check, setCheck] = useState<BundleCheckView | null>(null);
  const [checking, setChecking] = useState(false);
  const checkError = useAction();
  const runCheck = checkError.run;
  const action = useAction();
  const file = useRef<HTMLInputElement>(null);
  const latest = useRef(0);

  useEffect(() => {
    if (!text.trim()) {
      setCheck(null);
      return;
    }
    const ticket = ++latest.current;
    setChecking(true);
    const timer = setTimeout(() => {
      void runCheck(() => api.bundles.check(text, mode, chosen)).then((view) => {
        if (ticket !== latest.current) return;
        setCheck(view ?? null);
        setChecking(false);
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [text, mode, chosen, runCheck]);

  // Another file: asked again.
  const edit = (next: string) => {
    setText(next);
    setMode(undefined);
    setAcronym("");
  };
  const appItem = check?.items.find((i) => i.kind === "app");
  const read = async (chosen: File | undefined) => {
    if (!chosen) return;
    edit(await chosen.text());
  };

  const todo = check?.items.filter((i) => i.action !== "same") ?? [];
  const asks = mode !== undefined || (check?.items.some((i) => i.id !== null) ?? false);
  const save = async () => {
    const saved = await action.run(() => api.bundles.save(text, { mode, ...(chosen ? { acronym: chosen } : {}) }));
    if (!saved) return;
    toast.success(
      `Imported: ${saved.items
        .filter((i) => i.action !== "same")
        .map((i) => i.name)
        .join(", ")}`,
    );
    onImported?.();
    onClose();
    const app = saved.items.find((i) => i.kind === "app");
    const pipelines = saved.items.filter((i) => i.kind === "pipeline");
    if (app?.id) void navigate(`/apps/${app.id}`);
    else if (pipelines.length === 1 && pipelines[0].id) void navigate(`/pipelines/${pipelines[0].id}`);
  };

  return (
    <Modal
      title="Import YAML"
      size="lg"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!check?.ok || checking || todo.length === 0 || action.busy || (asks && !mode)}
            onClick={() => void save()}
            data-testid="import-save"
          >
            <IconUpload size={18} className="me-1" />
            {todo.length > 0 ? `Import ${todo.length}` : "Import"}
          </button>
        </>
      }
    >
      <div className="d-flex flex-column gap-3">
        <div className="text-secondary small">
          An App with its pipelines, as Export YAML writes it; or pipelines alone. If you already have some of it, you choose what
          happens. Everything is checked first; nothing is saved unless all of it can be.
        </div>
        <div className="d-flex gap-2 align-items-center">
          <input
            ref={file}
            type="file"
            accept=".yaml,.yml,text/yaml,application/yaml"
            className="form-control"
            onChange={(e) => void read(e.target.files?.[0])}
            aria-label="A YAML file"
            data-testid="import-file"
          />
        </div>
        <textarea
          className="form-control font-monospace source-editor"
          rows={12}
          spellCheck={false}
          placeholder="…or paste it here"
          value={text}
          onChange={(e) => edit(e.target.value)}
          aria-label="The YAML to import"
          data-testid="import-text"
        />
        <ErrorAlert error={checkError.error} />
        <ErrorAlert error={action.error} />
        {asks && (
          <fieldset data-testid="import-mode">
            <legend className="form-label">You already have some of this</legend>
            <label className="form-check">
              <input
                type="radio"
                name="import-mode"
                className="form-check-input"
                checked={mode === "update"}
                onChange={() => setMode("update")}
                data-testid="import-mode-update"
              />
              <span className="form-check-label">Update what I have</span>
            </label>
            <label className="form-check mb-0">
              <input
                type="radio"
                name="import-mode"
                className="form-check-input"
                checked={mode === "copy"}
                onChange={() => setMode("copy")}
                data-testid="import-mode-copy"
              />
              <span className="form-check-label">Install a copy under new names</span>
            </label>
          </fieldset>
        )}
        {mode === "copy" && appItem && (
          <label className="d-block">
            <span className="form-label">The copy's acronym</span>
            <input
              className="form-control font-monospace"
              value={acronym || (appItem.acronym ?? "")}
              onChange={(e) => setAcronym(e.target.value)}
              spellCheck={false}
              data-testid="import-acronym"
            />
            <span className="form-hint">How its pipelines and other Apps name it. Never changed after.</span>
          </label>
        )}
        {check && <CheckList check={check} />}
      </div>
    </Modal>
  );
}

/** The check of a file as an import saves it; `broken`: what to say of the pipelines it would break (row 50: an update's). */
export function CheckList({ check, broken }: Readonly<{ check: BundleCheckView; broken?: (names: string, one: boolean) => ReactNode }>) {
  return (
    <div className="d-flex flex-column gap-2" data-testid="import-check">
      {check.errors.map((e, i) => (
        <div key={i} className="text-danger small">
          {e.line !== undefined && <span className="me-1">Line {e.line}:</span>}
          {e.message}
        </div>
      ))}
      {check.items.map((item, index) => (
        <div key={index} className="border rounded p-2" data-testid="import-item">
          <div className="d-flex align-items-center gap-2">
            <span className="badge bg-secondary-lt">{item.kind === "app" ? "App" : "pipeline"}</span>
            <strong>{item.name}</strong>
            <span className={`badge ${ACTION[item.action].badge} ms-auto`}>{ACTION[item.action].label}</span>
          </div>
          {item.changes.length > 0 && (
            <ul className="small mb-0 mt-1 ps-3">
              {item.changes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          )}
          {item.errors.map((e, i) => (
            <div key={i} className="text-danger small mt-1">
              {e.line !== undefined && <span className="me-1">Line {e.line}:</span>}
              {e.path && <code className="me-1">{e.path}</code>}
              {e.message}
            </div>
          ))}
        </div>
      ))}
      {check.broken.length > 0 && (
        <div className="text-danger small" data-testid="import-broken">
          {broken ? (
            broken(check.broken.map((p) => `"${p.name}"`).join(", "), check.broken.length === 1)
          ) : (
            <>
              It would break {check.broken.map((p) => `"${p.name}"`).join(", ")}, which the file leaves out: add{" "}
              {check.broken.length === 1 ? "it" : "them"} to the file, or keep what {check.broken.length === 1 ? "it uses" : "they use"}.
            </>
          )}
        </div>
      )}
      {check.outside.length > 0 && <OutsideList outside={check.outside} />}
      {check.ok && check.items.every((i) => i.action === "same") && (
        <div className="text-secondary small">Everything in it is as you have it already.</div>
      )}
    </div>
  );
}

/**
 * M74-T3: what the file names outside itself, as Import binds it: one of yours, or none (then it starts nothing, or
 * reads nothing, until you choose one).
 */
function OutsideList({ outside }: Readonly<{ outside: BundleOutsideView[] }>) {
  return (
    <div className="border rounded p-2" data-testid="import-outside">
      <div className="fw-bold small mb-1">Outside this file</div>
      <ul className="small mb-0 ps-3">
        {outside.map((o, i) => (
          <li key={i} data-testid="import-outside-item">
            <code>{o.ref}</code> in {o.from}:{" "}
            {o.found ? (
              <strong>{o.found.title}</strong>
            ) : (
              <span className="text-warning">none of yours: {o.kind === "pipeline" ? "it starts nothing" : "it reads nothing"} until you choose one</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** "Export YAML": the App with its pipelines, or a pipeline, as a file to keep or import elsewhere. */
export function ExportYaml({ what, id }: Readonly<{ what: "app" | "pipeline"; id: string }>) {
  const action = useAction();
  const download = async () => {
    const file = await action.run(
      () => (what === "app" ? api.bundles.exportApp(id) : api.bundles.exportPipeline(id)),
      (error) => toast.error(error instanceof Error ? error.message : "The export failed"),
    );
    if (!file) return;
    const url = URL.createObjectURL(new Blob([file.text], { type: "application/yaml" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = file.filename;
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <button type="button" className="btn" disabled={action.busy} onClick={() => void download()} data-testid="export-yaml">
      <IconDownload size={18} className="me-1" />
      Export YAML
    </button>
  );
}
