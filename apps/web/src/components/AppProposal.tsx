import { type AppDraftConflictView, type BuilderChatView, type BuilderMessageView } from "@realentity/storm-shared";
import { AppChecklist } from "./AppChecklist";
import { NeedsCard } from "./NeedsCard";
import { IconDeviceFloppy, IconPencil } from "@tabler/icons-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "react-toastify";
import { ApiError } from "../lib/api";
import { api } from "../lib/endpoints";
import { useAction } from "../lib/use-load";
import { ErrorAlert } from "./ui";

/**
 * M34: an App the builder proposed with its pipelines: what each is (new) or what changes in it, its YAML, and one
 * Save all: the App and every pipeline, checked against it once more first.
 */
export function AppProposal({
  chat,
  message,
  onChanged,
  onUse,
}: {
  chat: BuilderChatView;
  message: BuilderMessageView;
  onChanged: () => void;
  /** M38-T5: in the App designer: the proposed App goes into it, to look at and save there. */
  onUse?: (source: string) => void;
}) {
  const proposal = message.appProposal!;
  const action = useAction();
  const open = proposal.status === "open";
  // M72-T2: the saved App changed since its draft began: what changed there, until the user decides.
  const [conflict, setConflict] = useState<AppDraftConflictView | null>(null);
  const save = async (overChanges = false) => {
    setConflict(null);
    const saved = await action.run(
      () => api.builder.saveApp(chat.chatId, message.messageId, overChanges),
      (error) => setConflict(conflictOf(error)),
    );
    if (!saved) return;
    toast.success(`Saved "${proposal.app.name}" and ${proposal.pipelines.length} pipeline(s)`);
    onChanged();
  };

  return (
    <div className={`card ${open ? "border-primary" : ""}`} data-testid="app-proposal">
      <div className="card-header">
        <div>
          <h3 className="card-title">{proposal.summary}</h3>
          <div className="text-secondary small">
            {proposal.status === "saved"
              ? "Saved"
              : proposal.status === "superseded"
                ? "Replaced by a later proposal"
                : "An App with its pipelines, saved together"}
          </div>
        </div>
        <div className="card-actions btn-list">
          {open && onUse && (
            <button type="button" className="btn btn-primary" onClick={() => onUse(proposal.app.source)} data-testid="builder-use-app">
              <IconPencil size={18} className="me-1" />
              Use in the designer
            </button>
          )}
          {open && (
            <button
              type="button"
              className={`btn ${onUse ? "" : "btn-primary"}`}
              disabled={action.busy}
              onClick={() => void save()}
              data-testid="save-app-proposal"
            >
              <IconDeviceFloppy size={18} className="me-1" />
              Save all
            </button>
          )}
          {proposal.savedAppId && (
            <Link to={`/apps/${proposal.savedAppId}`} className="btn">
              Open the App
            </Link>
          )}
        </div>
      </div>
      <div className="card-body d-flex flex-column gap-2">
        {conflict ? (
          <div className="alert alert-warning mb-0" data-testid="app-proposal-conflict">
            <div className="fw-bold mb-1">{conflict.message}</div>
            <ul className="small mb-2 ps-3">
              {conflict.changedSince.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
            <div className="btn-list">
              <button type="button" className="btn btn-warning" disabled={action.busy} onClick={() => void save(true)} data-testid="save-app-over-changes">
                Save over them
              </button>
              <button type="button" className="btn" onClick={() => setConflict(null)}>
                Keep them, don't save
              </button>
            </div>
          </div>
        ) : (
          <ErrorAlert error={action.error} />
        )}
        {/* M67-T7: what has to be set up before it works: said before it is saved, then ticked off once it is. */}
        {open && proposal.setup.length > 0 && (
          <div data-testid="app-proposal-setup">
            <div className="fw-bold mb-1">To make it work, once saved</div>
            <ul className="small mb-0 ps-3">
              {proposal.setup.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          </div>
        )}
        {proposal.savedAppId && <AppChecklist appId={proposal.savedAppId} />}
        {proposal.savedAppId && (
          <NeedsCard
            title="What it needs (shared by its pipelines)"
            load={() => api.apps.bindings(proposal.savedAppId!)}
            save={(body) => api.apps.setBindings(proposal.savedAppId!, body)}
          />
        )}
        {/* M70-T4: changed in place: what this one changes against the draft's last version (M72-T2). */}
        {proposal.changedSince && (
          <div data-testid="app-proposal-since">
            <div className="fw-bold mb-1">Changed since the last proposal</div>
            {proposal.changedSince.length === 0 ? (
              <div className="small text-secondary">Nothing</div>
            ) : (
              <ul className="small mb-0 ps-3">
                {proposal.changedSince.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        <Part title={`App: ${proposal.app.name}`} isNew={proposal.app.isNew} changes={proposal.app.changes} source={proposal.app.source} />
        {proposal.pipelines.map((p) => (
          <Part key={p.name} title={`Pipeline: ${p.name}`} isNew={p.isNew} changes={p.changes} source={p.source} />
        ))}
      </div>
    </div>
  );
}

/** A Save refused because the saved App changed since its draft began, with what changed; null: any other error. */
function conflictOf(error: unknown): AppDraftConflictView | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body as Partial<AppDraftConflictView> | null;
  return Array.isArray(body?.changedSince) ? { message: error.message, changedSince: body.changedSince } : null;
}

function Part({ title, isNew, changes, source }: { title: string; isNew: boolean; changes: string[]; source: string }) {
  return (
    <details data-testid="app-proposal-part">
      <summary>
        <strong>{title}</strong>{" "}
        <span className={`badge ${isNew ? "bg-green-lt" : "bg-blue-lt"} ms-1`}>{isNew ? "new" : `${changes.length} change(s)`}</span>
      </summary>
      {!isNew && changes.length > 0 && (
        <ul className="small mt-2 mb-2">
          {changes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      )}
      <pre className="json-block mt-2 mb-0">{source}</pre>
    </details>
  );
}
