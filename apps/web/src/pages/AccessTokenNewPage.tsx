import { type AccessGrantChoiceView, type AccessTokenMadeView } from "@realentity/storm-shared";
import { IconCopy, IconSearch } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import { CodeField } from "../components/CodeField";
import { ErrorAlert, Loading, PageHeader } from "../components/ui";
import { validCode } from "../lib/code";
import { api } from "../lib/endpoints";
import { allState, DESIGN_LINE, draftGrants, draftSummary, findApps, NONE, notReady, RIGHTS, setRight, setRun, type GrantDraft, type Right } from "../lib/token-grants";
import { useAction, useLoad } from "../lib/use-load";

const RIGHT_LABEL: Record<Right, string> = { read: "Read", write: "Write", changeMine: "Change my fields" };

/**
 * Settings → Access tokens → New token (M81): its name, its expiry, and its grants: every App with every type, a
 * search to find one, an All row that ticks each type there is now (no grant covers a type it doesn't name: one the
 * App gets later is reached by no token until it is granted). Made with the authenticator code, then shown once.
 */
export function AccessTokenNewPage() {
  const [made, setMade] = useState<AccessTokenMadeView | null>(null);
  return (
    <>
      <PageHeader pretitle={<Link to="/settings/access">Access tokens</Link>} title="New access token" />
      <div style={{ maxWidth: 820 }}>{made ? <MadeToken token={made} /> : <TokenForm onMade={setMade} />}</div>
    </>
  );
}

function TokenForm({ onMade }: { onMade: (token: AccessTokenMadeView) => void }) {
  const tokens = useLoad(() => api.accessTokens.list(), []);
  const choices = useLoad(() => api.accessTokens.choices(), []);
  const action = useAction();
  const [name, setName] = useState("");
  const [expires, setExpires] = useState("");
  const [draft, setDraft] = useState<GrantDraft>({});
  const [query, setQuery] = useState("");
  const [code, setCode] = useState("");
  const [design, setDesign] = useState(false);

  const grants = draftGrants(draft);
  const taken = (tokens.data ?? []).some((token) => token.name === name.trim());
  // M82: Design is a right too: a token with it and no grant is a token.
  const why = notReady({ name, taken, grants: grants.length + (design ? 1 : 0), code: validCode(code) });
  const all = choices.data ?? [];
  const shown = findApps(all, query);
  const granted = new Set(grants.map((grant) => grant.appId));
  const hidden = all.filter((choice) => granted.has(choice.appId) && !shown.includes(choice)).length;
  const summary = [...(design ? [DESIGN_LINE] : []), ...draftSummary(draft, all)];
  const changesMine = grants.some((grant) => grant.changeMine);

  const save = async () => {
    const madeToken = await action.run(() =>
      api.accessTokens.create({ name: name.trim(), expiresAt: expires ? new Date(`${expires}T23:59:59`).toISOString() : null, design, grants, code }),
    );
    if (madeToken) onMade(madeToken);
  };

  return (
    <div className="d-flex flex-column gap-3" data-testid="access-token-form">
      <ErrorAlert error={action.error ?? choices.error ?? tokens.error} />
      <div className="card">
        <div className="card-body">
          <label className="form-label w-100">
            Name
            <input className="form-control" value={name} onChange={(e) => setName(e.target.value)} placeholder="what uses it: my script, Claude…" data-testid="access-token-name" />
            {taken && <span className="form-hint text-red">You have a token with this name.</span>}
          </label>
          <label className="form-label w-100 mb-0">
            Expires
            <input type="date" className="form-control" value={expires} onChange={(e) => setExpires(e.target.value)} data-testid="access-token-expires" />
            <span className="form-hint">Empty: it doesn't expire. You can revoke it any time.</span>
          </label>
        </div>
      </div>

      <div className="card">
        <div className="card-body">
          <label className="form-check mb-0">
            <input type="checkbox" className="form-check-input" checked={design} onChange={(e) => setDesign(e.target.checked)} data-testid="access-token-design" />
            <span className="form-check-label">
              <strong>Design Apps</strong>: for an AI client designing Apps with you. It reads Storm's steps, formats and example Apps, and
              checks an App file as Import would: against your Apps by their names and counts, never their data. It saves nothing; you
              import the file.
            </span>
          </label>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <h3 className="card-title">What it may do</h3>
          {all.length > 0 && (
            <div className="card-actions">
              <div className="input-icon">
                <span className="input-icon-addon">
                  <IconSearch size={16} />
                </span>
                <input
                  className="form-control form-control-sm"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Find an App or a type"
                  aria-label="Find an App or a type"
                  data-testid="access-grant-search"
                />
              </div>
            </div>
          )}
        </div>
        <div className="card-body small text-secondary border-bottom">
          Each right is on a type, and the token gets nothing on a type you don't tick: one the App gets later too, until you
          give it. <em>All</em> ticks every type the App has now.
        </div>
        {!choices.data ? (
          <Loading />
        ) : all.length === 0 ? (
          <div className="card-body" data-testid="access-grant-none">
            You have no Apps yet, and a token reaches only Apps' data and pipelines. <Link to="/apps/new">Make or install an App</Link> first.
          </div>
        ) : (
          <div className="card-body">
            {shown.length === 0 && <div className="text-secondary mb-3">No App or type matches “{query}”.</div>}
            {hidden > 0 && (
              <div className="text-secondary small mb-3" data-testid="access-grant-hidden">
                {hidden === 1 ? "1 App you gave rights on isn't" : `${hidden} Apps you gave rights on aren't`} shown by the search: they are in the summary below.
              </div>
            )}
            {shown.map((choice) => (
              <AppGrants key={choice.appId} choice={choice} draft={draft} onChange={setDraft} />
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-body">
          <div className="form-label">It will</div>
          {summary.length === 0 ? (
            <div className="text-secondary small mb-3">Reach nothing yet: tick a right above.</div>
          ) : (
            <ul className="small mb-3" data-testid="access-token-summary">
              {summary.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          {changesMine && (
            <div className="alert alert-warning small" data-testid="access-token-mine-warning">
              Change my fields lets the program write what Storm trusts as yours: the addresses, recipients and checks your
              pipelines act on. Give it only to a program of your own, not to an AI client that reads emails or web pages.
            </div>
          )}
          <CodeField value={code} onChange={setCode} hint="Asked for every token: it lets a program in." testId="access-token-code" />
        </div>
        <div className="card-footer d-flex align-items-center gap-3">
          <button type="button" className="btn btn-primary" disabled={action.busy || why !== null} onClick={() => void save()} data-testid="access-token-save">
            Create token
          </button>
          <Link to="/settings/access" className="btn">
            Cancel
          </Link>
          {why && (
            <span className="small text-secondary" data-testid="access-token-why">
              {why}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/** One App's rights: run, and a row per type under an All row. */
function AppGrants({ choice, draft, onChange }: { choice: AccessGrantChoiceView; draft: GrantDraft; onChange: (next: (draft: GrantDraft) => GrantDraft) => void }) {
  const app = draft[choice.appId];
  return (
    <div className="mb-4" data-testid="access-grant-app" data-app={choice.name}>
      <div className="d-flex align-items-center mb-1">
        <strong className="flex-fill">{choice.name}</strong>
        <label className="form-check m-0 small">
          <input
            type="checkbox"
            className="form-check-input"
            checked={app?.run ?? false}
            onChange={(e) => onChange((d) => setRun(d, choice.appId, e.target.checked))}
            data-testid="access-grant-run"
          />
          <span className="form-check-label">Run its pipelines</span>
        </label>
      </div>
      <table className="table table-sm small mb-0">
        <thead>
          <tr>
            <th />
            {RIGHTS.map((right) => (
              <th key={right} className="text-center" style={{ width: "9rem" }}>
                {RIGHT_LABEL[right]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {choice.types.length === 0 ? (
            <tr>
              <td colSpan={4} className="text-secondary">
                No types: only its pipelines.
              </td>
            </tr>
          ) : (
            <>
              {choice.types.length > 1 && (
                <tr data-testid="access-grant-row" data-type="all">
                  <td className="text-secondary">All</td>
                  {RIGHTS.map((right) => (
                    <td key={right} className="text-center">
                      <AllBox
                        state={allState(draft, choice, right)}
                        onChange={(on) => onChange((d) => setRight(d, choice, null, right, on))}
                        label={`${choice.name} all types ${right}`}
                        testId={`access-grant-${right}`}
                      />
                    </td>
                  ))}
                </tr>
              )}
              {choice.types.map((type) => {
                const rights = app?.types[type.typeId] ?? NONE;
                return (
                  <tr key={type.typeId} data-testid="access-grant-row" data-type={type.title}>
                    <td>
                      {type.title}
                      {type.mine && <span className="text-secondary"> · of mine</span>}
                    </td>
                    {RIGHTS.map((right) => (
                      <td key={right} className="text-center">
                        <input
                          type="checkbox"
                          className="form-check-input"
                          checked={rights[right]}
                          onChange={(e) => onChange((d) => setRight(d, choice, type.typeId, right, e.target.checked))}
                          aria-label={`${choice.name} ${type.title} ${right}`}
                          data-testid={`access-grant-${right}`}
                        />
                      </td>
                    ))}
                  </tr>
                );
              })}
            </>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** The All row's box: ticked when every type has the right, mixed when some do. */
function AllBox({ state, onChange, label, testId }: { state: "on" | "off" | "mixed"; onChange: (on: boolean) => void; label: string; testId: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === "mixed";
  }, [state]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="form-check-input"
      checked={state === "on"}
      onChange={() => onChange(state !== "on")}
      aria-label={label}
      data-testid={testId}
    />
  );
}

/** The token just made: shown this once. */
function MadeToken({ token }: { token: AccessTokenMadeView }) {
  const navigate = useNavigate();
  const copy = () => void navigator.clipboard.writeText(token.token).then(() => toast.success("Copied"));
  return (
    <div className="card" data-testid="access-token-made">
      <div className="card-header">
        <h3 className="card-title">{token.name} is created</h3>
      </div>
      <div className="card-body">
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
      </div>
      <div className="card-footer">
        <button type="button" className="btn btn-primary" onClick={() => navigate("/settings/access")} data-testid="access-token-done">
          I have copied it
        </button>
      </div>
    </div>
  );
}
