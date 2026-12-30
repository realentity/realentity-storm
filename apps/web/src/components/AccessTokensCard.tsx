import { type AccessGrantChoiceView, type AccessGrantRequest, type AccessLogEntryView, type AccessTokenMadeView, type AccessTokenView } from "@realentity/storm-shared";
import { IconCopy, IconKey, IconList, IconPlus, IconTrash, IconBan } from "@tabler/icons-react";
import { useState } from "react";
import { toast } from "react-toastify";
import { validCode } from "../lib/code";
import { api } from "../lib/endpoints";
import { useAction, useLoad } from "../lib/use-load";
import { CodeField } from "./CodeField";
import { ErrorAlert, Loading, Modal } from "./ui";

type Rights = { read: boolean; write: boolean; changeMine: boolean };
const NONE: Rights = { read: false, write: false, changeMine: false };
/** A token's grants as the form holds them: per App, on all its types and on each, and run. */
type Draft = Record<string, { all: Rights; types: Record<string, Rights>; run: boolean }>;

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : null);

/** What a token's grants say, one line per App. */
function grantLines(token: AccessTokenView): string[] {
  const byApp = new Map<string, string[]>();
  for (const grant of token.grants) {
    const rights = [grant.read && "read", grant.write && "write", grant.changeMine && "change my fields"].filter(Boolean).join(", ");
    const parts = byApp.get(grant.appName) ?? [];
    if (rights) parts.push(`${grant.typeTitle ?? "all types"}: ${rights}`);
    if (grant.run) parts.push("run its pipelines");
    byApp.set(grant.appName, parts);
  }
  return [...byApp].map(([app, parts]) => `${app}: ${parts.join(" · ")}`);
}

/**
 * M81 (notes: public API): Settings → Access tokens. A token lets a program, a script or an MCP client in to the
 * public API (/api/v1) and MCP (/api/mcp), and reaches only what its grants name. Made with the authenticator code
 * and shown once; revoking and deleting ask first.
 */
export function AccessTokensCard() {
  const tokens = useLoad(() => api.accessTokens.list(), []);
  const action = useAction();
  const [making, setMaking] = useState(false);
  const [made, setMade] = useState<AccessTokenMadeView | null>(null);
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
          <button type="button" className="btn btn-sm" onClick={() => setMaking(true)} data-testid="access-token-add">
            <IconPlus size={16} className="me-1" />
            Make a token
          </button>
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
                  {token.grants.length === 0 && <div className="text-secondary">No grants: it reaches nothing.</div>}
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
      {making && (
        <TokenForm
          names={(tokens.data ?? []).map((t) => t.name)}
          onClose={() => setMaking(false)}
          onMade={(token) => {
            setMaking(false);
            setMade(token);
            tokens.reload();
          }}
        />
      )}
      {made && <MadeToken token={made} onClose={() => setMade(null)} />}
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

/** Making a token: its name, its expiry, and its grants per App and type. */
function TokenForm({ names, onClose, onMade }: { names: string[]; onClose: () => void; onMade: (token: AccessTokenMadeView) => void }) {
  const choices = useLoad(() => api.accessTokens.choices(), []);
  const action = useAction();
  const [name, setName] = useState("");
  const [expires, setExpires] = useState("");
  const [draft, setDraft] = useState<Draft>({});
  const [code, setCode] = useState("");

  const grants: AccessGrantRequest[] = Object.entries(draft).flatMap(([appId, app]) => {
    const rows: AccessGrantRequest[] = [];
    if (app.all.read || app.all.write || app.all.changeMine || app.run) rows.push({ appId, typeId: null, ...app.all, run: app.run });
    for (const [typeId, rights] of Object.entries(app.types))
      if (rights.read || rights.write || rights.changeMine) rows.push({ appId, typeId, ...rights, run: false });
    return rows;
  });
  const changesMine = grants.some((g) => g.changeMine);
  const taken = names.includes(name.trim());
  const ready = name.trim() !== "" && !taken && grants.length > 0 && validCode(code);

  const set = (appId: string, typeId: string | null, right: keyof Rights, on: boolean) =>
    setDraft((d) => {
      const app = d[appId] ?? { all: NONE, types: {}, run: false };
      const current = typeId === null ? app.all : (app.types[typeId] ?? NONE);
      // Change my fields needs write: one goes with the other.
      const next: Rights = { ...current, [right]: on, ...(right === "changeMine" && on ? { write: true } : {}), ...(right === "write" && !on ? { changeMine: false } : {}) };
      return { ...d, [appId]: typeId === null ? { ...app, all: next } : { ...app, types: { ...app.types, [typeId]: next } } };
    });
  const setRun = (appId: string, on: boolean) => setDraft((d) => ({ ...d, [appId]: { ...(d[appId] ?? { all: NONE, types: {}, run: false }), run: on } }));

  const save = async () => {
    const madeToken = await action.run(() =>
      api.accessTokens.create({ name: name.trim(), expiresAt: expires ? new Date(`${expires}T23:59:59`).toISOString() : null, grants, code }),
    );
    if (madeToken) onMade(madeToken);
  };

  const rightBoxes = (choice: AccessGrantChoiceView, typeId: string | null, label: string, mine: boolean) => {
    const app = draft[choice.appId];
    const rights = (typeId === null ? app?.all : app?.types[typeId]) ?? NONE;
    return (
      <tr key={typeId ?? "all"} data-testid="access-grant-row" data-type={typeId === null ? "all" : label}>
        <td>
          {label}
          {mine && <span className="text-secondary small"> · of mine</span>}
        </td>
        {(["read", "write", "changeMine"] as const).map((right) => (
          <td key={right} className="text-center">
            <input
              type="checkbox"
              className="form-check-input"
              checked={rights[right]}
              onChange={(e) => set(choice.appId, typeId, right, e.target.checked)}
              aria-label={`${choice.name} ${label} ${right}`}
              data-testid={`access-grant-${right}`}
            />
          </td>
        ))}
      </tr>
    );
  };

  return (
    <Modal
      title="Make an access token"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={action.busy || !ready} onClick={() => void save()} data-testid="access-token-save">
            Make it
          </button>
        </>
      }
    >
      <ErrorAlert error={action.error ?? choices.error} />
      <label className="form-label w-100">
        Name
        <input className="form-control" value={name} onChange={(e) => setName(e.target.value)} placeholder="what uses it: my script, Claude…" data-testid="access-token-name" />
        {taken && <span className="form-hint text-red">You have a token with this name.</span>}
      </label>
      <label className="form-label w-100">
        Expires
        <input type="date" className="form-control" value={expires} onChange={(e) => setExpires(e.target.value)} data-testid="access-token-expires" />
        <span className="form-hint">Empty: it doesn't expire. You can revoke it any time.</span>
      </label>
      <div className="form-label">What it may do</div>
      {!choices.data ? (
        <Loading />
      ) : (
        choices.data.map((choice) => (
          <div key={choice.appId} className="mb-3" data-testid="access-grant-app" data-app={choice.name}>
            <div className="d-flex align-items-center">
              <strong className="flex-fill">{choice.name}</strong>
              <label className="form-check m-0 small">
                <input
                  type="checkbox"
                  className="form-check-input"
                  checked={draft[choice.appId]?.run ?? false}
                  onChange={(e) => setRun(choice.appId, e.target.checked)}
                  data-testid="access-grant-run"
                />
                <span className="form-check-label">Run its pipelines</span>
              </label>
            </div>
            <table className="table table-sm small mb-0">
              <thead>
                <tr>
                  <th />
                  <th className="text-center">Read</th>
                  <th className="text-center">Write</th>
                  <th className="text-center">Change my fields</th>
                </tr>
              </thead>
              <tbody>
                {rightBoxes(choice, null, "All its types (later ones too)", false)}
                {choice.types.map((type) => rightBoxes(choice, type.typeId, type.title, type.mine))}
              </tbody>
            </table>
          </div>
        ))
      )}
      {changesMine && (
        <div className="alert alert-warning small" data-testid="access-token-mine-warning">
          Change my fields lets the program write what Storm trusts as yours: the addresses, recipients and checks your
          pipelines act on. Give it only to a program of your own, not to an AI client that reads emails or web pages.
        </div>
      )}
      <CodeField value={code} onChange={setCode} hint="Asked for every token: it lets a program in." testId="access-token-code" />
    </Modal>
  );
}

/** The token just made: shown this once. */
function MadeToken({ token, onClose }: { token: AccessTokenMadeView; onClose: () => void }) {
  const copy = () => void navigator.clipboard.writeText(token.token).then(() => toast.success("Copied"));
  return (
    <Modal
      title={`${token.name} is made`}
      onClose={onClose}
      footer={
        <button type="button" className="btn btn-primary" onClick={onClose} data-testid="access-token-done">
          I have copied it
        </button>
      }
    >
      <p>Copy it now: Storm keeps only its hash, so it can't show it again.</p>
      <div className="input-group">
        <input className="form-control font-monospace" readOnly value={token.token} data-testid="access-token-value" />
        <button type="button" className="btn" onClick={copy} aria-label="Copy the token">
          <IconCopy size={16} />
        </button>
      </div>
      <p className="small text-secondary mt-2 mb-0">
        Send it as <code>Authorization: Bearer {token.prefix}…</code>
      </p>
    </Modal>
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
