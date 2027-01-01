import { type AccessLogEntryView, type AccessTokenView } from "@realentity/storm-shared";
import { IconKey, IconList, IconPlus, IconTrash, IconBan } from "@tabler/icons-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "react-toastify";
import { api } from "../lib/endpoints";
import { DESIGN_LINE } from "../lib/token-grants";
import { useAction, useLoad } from "../lib/use-load";
import { ErrorAlert, Loading, Modal } from "./ui";

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : null);

/** What a token's grants say, one line per App. */
function grantLines(token: AccessTokenView): string[] {
  const byApp = new Map<string, string[]>();
  for (const grant of token.grants) {
    const rights = [grant.read && "read", grant.write && "write", grant.changeMine && "change my fields"].filter(Boolean).join(", ");
    const parts = byApp.get(grant.appName) ?? [];
    // The App's own grant (no type) holds only run: a right on no type gives nothing, so it isn't said.
    if (rights && grant.typeTitle !== null) parts.push(`${grant.typeTitle}: ${rights}`);
    if (grant.run) parts.push("run its pipelines");
    byApp.set(grant.appName, parts);
  }
  return [...byApp].map(([app, parts]) => `${app}: ${parts.join(" · ")}`);
}

/**
 * M81 (notes: public API): Settings → Access tokens. A token lets a program, a script or an MCP client in to the
 * public API (/api/v1) and MCP (/api/mcp), and reaches only what its grants name. Made on its own page
 * (AccessTokenNewPage), with the authenticator code, and shown once; revoking and deleting ask first.
 */
export function AccessTokensCard() {
  const tokens = useLoad(() => api.accessTokens.list(), []);
  const action = useAction();
  const [revoking, setRevoking] = useState<AccessTokenView | null>(null);
  const [deleting, setDeleting] = useState<AccessTokenView | null>(null);
  const [logOf, setLogOf] = useState<AccessTokenView | null>(null);
  const origin = window.location.origin;

  return (
    <div className="card" data-testid="access-tokens">
      <div className="card-header">
        <h3 className="card-title">
          <IconKey size={18} className="me-2" />
          Access tokens
        </h3>
        <div className="card-actions">
          <Link to="/settings/access/new" className="btn btn-sm" data-testid="access-token-add">
            <IconPlus size={16} className="me-1" />
            New token
          </Link>
        </div>
      </div>
      <ErrorAlert error={action.error ?? tokens.error} />
      <div className="card-body small text-secondary border-bottom">
        For a program, a script or an AI client (MCP) to read and change your Apps' data, or run their pipelines. Each token
        reaches only what you grant it, App by App and type by type. Your own fields (those of mine) need a right of their
        own: what a program writes is untrusted, like what a pipeline reads, so it can never decide where Storm sends
        anything. The API is at <code>{origin}/api/v1</code> (its description at <code>/api/v1/openapi.json</code>), MCP at{" "}
        <code>{origin}/api/mcp</code>.
      </div>
      {!tokens.data ? (
        <Loading />
      ) : tokens.data.length === 0 ? (
        <div className="card-body text-secondary" data-testid="access-tokens-none">
          None yet.
        </div>
      ) : (
        <div className="list-group list-group-flush">
          {tokens.data.map((token) => (
            <div key={token.accessTokenId} className="list-group-item" data-testid="access-token">
              <div className="d-flex align-items-start gap-3">
                <div className="flex-fill small">
                  <div>
                    <strong>{token.name}</strong> · <code>{token.prefix}…</code>{" "}
                    <span
                      className={`badge ms-1 ${token.status === "active" ? "bg-green-lt" : "bg-secondary-lt"}`}
                      data-testid="access-token-status"
                    >
                      {token.status}
                    </span>
                  </div>
                  {grantLines(token).map((line) => (
                    <div key={line} data-testid="access-token-grant">
                      {line}
                    </div>
                  ))}
                  {token.design && <div data-testid="access-token-design-line">{DESIGN_LINE}</div>}
                  {token.grants.length === 0 && !token.design && <div className="text-secondary">No grants: it reaches nothing.</div>}
                  <div className="text-secondary">
                    {token.expiresAt ? `Expires ${when(token.expiresAt)}` : "Doesn't expire"}
                    {" · "}
                    {token.lastUsedAt ? `last used ${when(token.lastUsedAt)}` : "never used"}
                  </div>
                </div>
                <button type="button" className="btn btn-sm" onClick={() => setLogOf(token)} aria-label={`${token.name}'s log`} data-testid="access-token-log">
                  <IconList size={16} />
                </button>
                {token.status !== "revoked" && (
                  <button type="button" className="btn btn-sm" onClick={() => setRevoking(token)} data-testid="access-token-revoke">
                    <IconBan size={16} className="me-1" />
                    Revoke
                  </button>
                )}
                <button type="button" className="btn btn-sm btn-ghost-danger" onClick={() => setDeleting(token)} aria-label={`Delete ${token.name}`} data-testid="access-token-delete">
                  <IconTrash size={16} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {revoking && (
        <Modal
          title={`Revoke ${revoking.name}?`}
          onClose={() => setRevoking(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setRevoking(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-testid="access-token-revoke-confirm"
                onClick={() =>
                  void action.run(() => api.accessTokens.revoke(revoking.accessTokenId)).then((done) => {
                    setRevoking(null);
                    if (!done) return;
                    toast.success(`${revoking.name} is revoked`);
                    tokens.reload();
                  })
                }
              >
                Revoke
              </button>
            </>
          }
        >
          Every program using it is refused from now on. It stays listed, with its log, until you delete it.
        </Modal>
      )}
      {deleting && (
        <Modal
          title={`Delete ${deleting.name}?`}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setDeleting(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-testid="access-token-delete-confirm"
                onClick={() =>
                  void action.run(() => api.accessTokens.remove(deleting.accessTokenId).then(() => true)).then((done) => {
                    setDeleting(null);
                    if (!done) return;
                    toast.success(`${deleting.name} is deleted`);
                    tokens.reload();
                  })
                }
              >
                Delete
              </button>
            </>
          }
        >
          It stops working at once, and its log goes with it. Runs it started keep its name in History.
        </Modal>
      )}
      {logOf && <TokenLog token={logOf} onClose={() => setLogOf(null)} />}
    </div>
  );
}

/** A token's last calls: when, what, the answer, from where. */
function TokenLog({ token, onClose }: { token: AccessTokenView; onClose: () => void }) {
  const log = useLoad(() => api.accessTokens.log(token.accessTokenId), [token.accessTokenId]);
  return (
    <Modal title={`${token.name}: its calls`} onClose={onClose}>
      <ErrorAlert error={log.error} />
      {!log.data ? (
        <Loading />
      ) : log.data.length === 0 ? (
        <div className="text-secondary">No calls yet.</div>
      ) : (
        <table className="table table-sm small" data-testid="access-token-log-table">
          <tbody>
            {log.data.map((entry: AccessLogEntryView, i) => (
              <tr key={i}>
                <td>{when(entry.at)}</td>
                <td>
                  {entry.method} <code>{entry.route}</code>
                </td>
                <td className={entry.status < 400 ? "text-green" : "text-red"}>{entry.status}</td>
                <td className="text-secondary">{entry.address}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}
