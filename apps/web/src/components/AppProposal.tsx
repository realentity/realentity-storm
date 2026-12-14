import { type AppDraftConflictView, type AppProposalView, type BuilderChatView, type BuilderMessageView } from "@realentity/storm-shared";
import { AppChecklist } from "./AppChecklist";
import { DraftConflict } from "./DraftConflict";
import { NeedsCard } from "./NeedsCard";
import { ProposalCheck } from "./ProposalCheck";
import { ProposedMappings } from "./ProposedMappings";
import { IconDeviceFloppy, IconPencil } from "@tabler/icons-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "react-toastify";
import { agreedTo, conflictOf, type SaveAnswers } from "../lib/draft-conflict";
import { api } from "../lib/endpoints";
import { changeOf, type PartChange } from "../lib/proposal";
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
  // M72-T2, M72-T4: what Save asks first, and what the user said yes to so far, until they decide.
  const [asked, setAsked] = useState<{ conflict: AppDraftConflictView; answers: SaveAnswers } | null>(null);
  const save = async (answers: SaveAnswers = {}) => {
    setAsked(null);
    const saved = await action.run(
      () => api.builder.saveApp(chat.chatId, message.messageId, answers),
      (error) => {
        const conflict = conflictOf(error);
        setAsked(conflict && { conflict, answers });
      },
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
          {open && <ChangesWhat app={proposal.app} />}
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
        {open && proposal.check && <ProposalCheck check={proposal.check} />}
        {asked ? (
          <DraftConflict
            conflict={asked.conflict}
            busy={action.busy}
            onSave={() => void save(agreedTo(asked.answers, asked.conflict))}
            onKeep={() => setAsked(null)}
            testId="app-proposal-conflict"
            saveTestId="save-app-over-changes"
          />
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
          <Part
            key={p.name}
            title={`Pipeline: ${p.name}`}
            isNew={p.isNew}
            changes={p.changes}
            source={p.source}
            changing={open ? changeOf(p.pipelineId, p.nameNow, p.name) : null}
            mappings={p.mappings ?? []}
            editor={p.savedPipelineId ? `/pipelines/${p.savedPipelineId}/edit` : null}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * M72-T10 (references by id): what Save all changes, by id: the user's App (by its name now, linked; a rename said),
 * or a new App.
 */
function ChangesWhat({ app }: Readonly<{ app: AppProposalView["app"] }>) {
  const change = changeOf(app.appId, app.nameNow, app.name);
  return (
    <div className="small" data-testid="app-proposal-changes-what">
      {change ? (
        <>
          Changes your App <Link to={`/apps/${change.id}`}>&quot;{change.nameNow}&quot;</Link>
          {change.renamed && <>, renamed &quot;{app.name}&quot;</>}
        </>
      ) : (
        <>Makes a new App &quot;{app.name}&quot;</>
      )}
    </div>
  );
}

function Part({
  title,
  isNew,
  changes,
  source,
  changing = null,
  mappings = [],
  editor = null,
}: {
  title: string;
  isNew: boolean;
  changes: string[];
  source: string;
  /** M72-T10: the saved pipeline it changes, by id: linked under its name now; a rename said. */
  changing?: PartChange | null;
  /** M75-T5: its mappers, shown unfolded to check; once saved, its editor, where each opens. */
  mappings?: AppProposalView["pipelines"][number]["mappings"];
  editor?: string | null;
}) {
  return (
    <>
    <details data-testid="app-proposal-part">
      <summary>
        <strong>{title}</strong>{" "}
        <span className={`badge ${isNew ? "bg-green-lt" : "bg-blue-lt"} ms-1`}>{isNew ? "new" : `${changes.length} change(s)`}</span>
        {changing && (
          <span className="small text-secondary ms-2" data-testid="app-proposal-part-changes">
            changes your <Link to={`/pipelines/${changing.id}`}>&quot;{changing.nameNow}&quot;</Link>
            {changing.renamed && ", renamed"}
          </span>
        )}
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
    <ProposedMappings mappings={mappings} editor={editor} />
    </>
  );
}
