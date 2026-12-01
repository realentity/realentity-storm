import { type AppDraftConflictView, type BundleCheckView, type BundleItemView, type BundleMode } from "@realentity/storm-shared";
import { IconDownload, IconFileImport, IconUpload } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import { agreedTo, conflictOf, type SaveAnswers } from "../lib/draft-conflict";
import { api } from "../lib/endpoints";
import { useAction } from "../lib/use-load";
import { DraftConflict } from "./DraftConflict";
import { LossList } from "./LossList";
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
 * it, App first, or nothing; an update that removes something, or that the saved data loses by, asks first (M72-T7).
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
  const [check, setCheck] = useState<BundleCheckView | null>(null);
  const [checking, setChecking] = useState(false);
  const checkError = useAction();
  const runCheck = checkError.run;
  const action = useAction();
  const file = useRef<HTMLInputElement>(null);
  const latest = useRef(0);
  /** What it asked, about this text and this choice. */
  const [asked, setAsked] = useState<{ conflict: AppDraftConflictView; answers: SaveAnswers; text: string; mode?: BundleMode } | null>(null);
  const question = asked?.text === text && asked.mode === mode ? asked : null;

  useEffect(() => {
    if (!text.trim()) {
      setCheck(null);
      return;
    }
    const ticket = ++latest.current;
    setChecking(true);
    const timer = setTimeout(() => {
      void runCheck(() => api.bundles.check(text, mode)).then((view) => {
        if (ticket !== latest.current) return;
        setCheck(view ?? null);
        setChecking(false);
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [text, mode, runCheck]);

  // Another file: asked again.
  const edit = (next: string) => {
    setText(next);
    setMode(undefined);
  };
  const read = async (chosen: File | undefined) => {
    if (!chosen) return;
    edit(await chosen.text());
  };

  const todo = check?.items.filter((i) => i.action !== "same") ?? [];
  const asks = mode !== undefined || (check?.items.some((i) => i.id !== null) ?? false);
  const save = async (answers: SaveAnswers = {}) => {
    setAsked(null);
    const saved = await action.run(
      () => api.bundles.save(text, { mode, losses: answers.losses, choices: answers.choices }),
      (error) => {
        const conflict = conflictOf(error);
        if (!conflict) return;
        // A question, not an error.
        action.clearError();
        setAsked({ conflict, answers, text, mode });
      },
    );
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
        {check && <CheckList check={check} />}
        {question && (
          <DraftConflict
            conflict={question.conflict}
            busy={action.busy}
            onSave={(picked) => void save(agreedTo(question.answers, question.conflict, picked))}
            onKeep={() => setAsked(null)}
            testId="import-conflict"
            saveTestId="import-anyway"
          />
        )}
      </div>
    </Modal>
  );
}

function CheckList({ check }: Readonly<{ check: BundleCheckView }>) {
  return (
    <div className="d-flex flex-column gap-2" data-testid="import-check">
      {check.errors.map((e, i) => (
        <div key={i} className="text-danger small">
          {e.line !== undefined && <span className="me-1">Line {e.line}:</span>}
          {e.message}
        </div>
      ))}
      {check.items.map((item) => (
        <div key={`${item.kind}:${item.name}`} className="border rounded p-2" data-testid="import-item">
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
      {check.losses.length > 0 && (
        <div data-testid="import-losses">
          <div className="fw-bold mb-1">What updating it removes, and what happens to saved data</div>
          <LossList losses={check.losses} />
        </div>
      )}
      {check.broken.length > 0 && (
        <div className="text-danger small" data-testid="import-broken">
          It would break {check.broken.map((p) => `"${p.name}"`).join(", ")}, which the file leaves out: add{" "}
          {check.broken.length === 1 ? "it" : "them"} to the file, or keep what {check.broken.length === 1 ? "it uses" : "they use"}.
        </div>
      )}
      {check.ok && check.items.every((i) => i.action === "same") && (
        <div className="text-secondary small">Everything in it is as you have it already.</div>
      )}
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
