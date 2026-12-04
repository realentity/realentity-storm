import { IconMessage, IconPencil, IconTrash } from "@tabler/icons-react";
import { Link } from "react-router-dom";
import { toast } from "react-toastify";
import { api } from "../lib/endpoints";
import { formatDateTime } from "../lib/format";
import { useAction, useLoad } from "../lib/use-load";
import { ErrorAlert } from "./ui";

/**
 * M72-T2: the App drafts, changed in a chat or the designer and not saved yet, one per App: each goes on in its latest
 * chat or in the designer, where Save all saves it whole. Discarded, it is kept (never deleted) and the App stays as it was.
 */
export function AppDrafts({ onChanged }: { onChanged?: () => void }) {
  const drafts = useLoad(() => api.appDrafts.list(), []);
  const action = useAction();
  if (!drafts.data?.length && !drafts.error) return null;

  const discard = async (draftId: string, name: string, isNew: boolean) => {
    const question = isNew
      ? `Discard the draft of the new App "${name}"? Nothing of it is saved.`
      : `Discard the draft of "${name}"? Its changes aren't saved; the App stays as it is.`;
    if (!window.confirm(question)) return;
    let failed = false;
    await action.run(
      () => api.appDrafts.discard(draftId),
      () => (failed = true),
    );
    if (failed) return;
    toast.info(`Discarded the draft of "${name}"`);
    drafts.reload();
    onChanged?.();
  };

  return (
    <div className="mb-3" data-testid="app-drafts">
      <h3 className="mb-2">Drafts, not saved yet</h3>
      <ErrorAlert error={drafts.error ?? action.error} />
      <div className="row row-cards">
        {drafts.data?.map((d) => (
          <div key={d.draftId} className="col-md-6 col-xl-4">
            <div className="card h-100 border-primary" data-testid="app-draft-card">
              <div className="card-body">
                <div className="d-flex align-items-center gap-2 mb-2">
                  <h3 className="card-title mb-0">Draft: {d.name}</h3>
                  <span className={`badge ${d.appId ? "bg-blue-lt" : "bg-green-lt"} ms-auto`}>{d.appId ? "changes" : "new App"}</span>
                </div>
                <div className="text-secondary small">
                  {d.pipelines.length === 0 ? "No pipelines in it" : `Pipelines: ${d.pipelines.join(", ")}`}
                </div>
                <div className="text-secondary small mt-1">
                  Version {d.version}, changed {formatDateTime(d.dateUpdated)}
                </div>
              </div>
              <div className="card-footer btn-list">
                {d.chatIds[0] && (
                  <Link to={`/builder/${d.chatIds[0]}`} className="btn btn-primary" data-testid="app-draft-continue">
                    <IconMessage size={18} className="me-1" />
                    Go on in the chat
                  </Link>
                )}
                <Link to={d.appId ? `/apps/${d.appId}/edit?draft=${d.draftId}` : `/apps/new?draft=${d.draftId}`} className="btn" data-testid="app-draft-design">
                  <IconPencil size={18} className="me-1" />
                  Open in the designer
                </Link>
                <button
                  type="button"
                  className="btn"
                  disabled={action.busy}
                  onClick={() => void discard(d.draftId, d.name, d.appId === null)}
                  data-testid="app-draft-discard"
                >
                  <IconTrash size={18} className="me-1" />
                  Discard
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
