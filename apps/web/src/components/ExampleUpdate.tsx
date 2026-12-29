import { type ExampleUpdateCheckView } from "@realentity/storm-shared";
import { IconRefresh } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "react-toastify";
import { api } from "../lib/endpoints";
import { useAction, useLoad } from "../lib/use-load";
import { CheckList } from "./ImportYaml";
import { ErrorAlert, Modal } from "./ui";

/**
 * Row 50: an App installed from one of Storm's examples, updated from it. A notice when Storm's example is newer than
 * what was installed; for an App installed before Storm kept that, a button to check. Either opens what the update
 * would change, part by part, as an import is checked (it is one), with what it leaves as it is; nothing is saved
 * before Update, and Restore takes it back.
 */
export function ExampleUpdate({ appId, onUpdated }: Readonly<{ appId: string; onUpdated: () => void }>) {
  const status = useLoad(() => api.apps.example(appId), [appId]);
  const [open, setOpen] = useState(false);
  const example = status.data?.example;
  if (!example || example.newer === false) return null;
  const done = () => {
    status.reload();
    onUpdated();
  };
  return (
    <>
      {example.newer ? (
        <div className="alert alert-info d-flex align-items-center gap-2" data-testid="example-newer">
          <IconRefresh size={18} />
          <span className="me-auto">A newer {example.name} example comes with Storm.</span>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setOpen(true)} data-testid="example-update">
            Update from the example
          </button>
        </div>
      ) : (
        <div className="d-flex align-items-center gap-2 text-secondary small mb-3" data-testid="example-from">
          <span>Installed from the {example.name} example.</span>
          <button type="button" className="btn btn-sm" onClick={() => setOpen(true)} data-testid="example-update">
            <IconRefresh size={16} className="me-1" />
            Update from the example
          </button>
        </div>
      )}
      {open && <UpdateDialog appId={appId} name={example.name} onClose={() => setOpen(false)} onUpdated={done} />}
    </>
  );
}

function UpdateDialog({ appId, name, onClose, onUpdated }: Readonly<{ appId: string; name: string; onClose: () => void; onUpdated: () => void }>) {
  const [check, setCheck] = useState<ExampleUpdateCheckView | null>(null);
  const checking = useAction();
  const runCheck = checking.run;
  const action = useAction();

  useEffect(() => {
    void runCheck(() => api.apps.checkExampleUpdate(appId)).then((view) => setCheck(view ?? null));
  }, [appId, runCheck]);

  const changes = check?.items.filter((i) => i.action !== "same") ?? [];
  const update = async () => {
    const saved = await action.run(() => api.apps.updateFromExample(appId));
    if (!saved) return;
    toast.success(`Updated from the ${name} example: ${saved.items.filter((i) => i.action !== "same").map((i) => i.name).join(", ")}`);
    onUpdated();
    onClose();
  };

  return (
    <Modal
      title={`Update from the ${name} example`}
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
            disabled={!check?.ok || changes.length === 0 || action.busy}
            onClick={() => void update()}
            data-testid="example-update-save"
          >
            Update
          </button>
        </>
      }
    >
      <ErrorAlert error={checking.error ?? action.error} />
      {!check && !checking.error && <div className="text-secondary">Checking…</div>}
      {check && (
        <div className="d-flex flex-column gap-3" data-testid="example-update-check">
          <p className="mb-0">
            The App and its pipelines as the example has them now. What you changed in them yourself is replaced; a pipeline that is on stays on, a
            new one comes in off. Restore, on this page, takes it back.
          </p>
          <CheckList
            check={check}
            broken={(names, one) => (
              <>
                It would break {names}, which the example no longer has: delete {one ? "it" : "them"} on {one ? "its page" : "their pages"}, or change{" "}
                {one ? "it" : "them"}, first.
              </>
            )}
          />
          {check.kept.length > 0 && (
            <div className="border rounded p-2" data-testid="example-kept">
              <div className="fw-bold small mb-1">No longer in the example: kept as they are</div>
              <ul className="small mb-0 ps-3">
                {check.kept.map((p) => (
                  <li key={p.pipelineId}>
                    <Link to={`/pipelines/${p.pipelineId}`}>{p.name}</Link>: delete it on its page if you don't want it
                  </li>
                ))}
              </ul>
            </div>
          )}
          {check.skipped.length > 0 && (
            <div className="text-secondary small" data-testid="example-skipped">
              Deleted since it was installed, so not added back: {check.skipped.join(", ")}.
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
