import { appAcronym, appMap, groupByCategory, needMet, type AppSummaryView, type SetupView } from "@realentity/storm-shared";
import { IconCheck, IconDownload, IconKey, IconMap, IconSparkles, IconX } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import { api } from "../lib/endpoints";
import { EXAMPLES, type ExampleEntry } from "../lib/examples";
import { useAction, useLoad } from "../lib/use-load";
import { AppMap } from "./AppMap";
import { CategoryGroups } from "./CategoryGroups";
import { ErrorAlert, Modal } from "./ui";

/**
 * M40-T2: examples to start from: an App with the pipelines that fill it, what each needs set up (ticked when it is),
 * its map, and Install: imported as one file, its pipelines off; installed again, under names of its own. Install asks
 * first, saying what it adds. Row 54: the starter first, then the rest by their categories.
 */
export function ExamplesGallery({ apps, onInstalled }: Readonly<{ apps: AppSummaryView[]; onInstalled?: () => void }>) {
  const setup = useLoad(() => api.examples.setup(), []);
  const action = useAction();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState<ExampleEntry | null>(null);
  // M74-T3: installed again, under the acronym proposed (free among the user's Apps) or the one the user writes instead.
  const [acronym, setAcronym] = useState("");
  const [proposed, setProposed] = useState<string | null>(null);
  const again = confirming ? installedAs(confirming, apps) !== undefined : false;
  useEffect(() => {
    setProposed(null);
    if (!confirming || !again) return;
    let current = true;
    api.bundles
      .check(confirming.bundle, "copy")
      .then((view) => current && setProposed(view.items.find((i) => i.kind === "app")?.acronym ?? null))
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [confirming, again]);
  const close = () => {
    setConfirming(null);
    setAcronym("");
    action.clearError();
  };
  const install = async (example: ExampleEntry) => {
    const chosen = again && acronym.trim() ? { acronym: acronym.trim() } : {};
    const done = await action.run(() => api.bundles.save(example.bundle, { mode: "copy", example: { id: example.id, needs: example.needs }, ...chosen }));
    const appId = done?.items.find((i) => i.kind === "app")?.id;
    if (!appId) return;
    toast.success(`Installed ${example.name}: its pipelines are off until you switch them on`);
    onInstalled?.();
    void navigate(`/apps/${appId}`);
  };
  return (
    <div className="mt-4" data-testid="examples">
      <h2 className="mb-1">Examples to start from</h2>
      <p className="text-secondary">
        An App with the pipelines that fill it, ready to install. Its pipelines start off: try them, then switch them on. Installed twice,
        it is two.
      </p>
      {(() => {
        const cards = (examples: ExampleEntry[]) => (
          <div className="row row-cards mb-3">
            {examples.map((example) => (
              <ExampleCard
                key={example.id}
                example={example}
                setup={setup.data ?? null}
                installed={installedAs(example, apps)}
                busy={action.busy}
                onInstall={() => setConfirming(example)}
              />
            ))}
          </div>
        );
        const starters = EXAMPLES.filter((e) => e.starter);
        return (
          <>
            {starters.length > 0 && cards(starters)}
            <CategoryGroups
              groups={groupByCategory(
                EXAMPLES.filter((e) => !e.starter),
                (e) => e.category,
              )}
              page="examples"
              testId="example-group"
              render={cards}
            />
          </>
        );
      })()}
      {confirming && (
        <Modal
          title={`Install ${confirming.name}?`}
          onClose={close}
          footer={
            <>
              <button type="button" className="btn" onClick={close}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={action.busy}
                onClick={() => void install(confirming)}
                data-testid="example-install-confirm"
              >
                <IconDownload size={16} className="me-1" />
                {installedAs(confirming, apps) ? "Install a copy" : "Install"}
              </button>
            </>
          }
        >
          <InstallSummary example={confirming} setup={setup.data ?? null} installed={installedAs(confirming, apps)} />
          {again && proposed && (
            <label className="d-block mt-3">
              <span className="form-label">The copy's acronym</span>
              <input
                className="form-control font-monospace"
                value={acronym || proposed}
                onChange={(e) => setAcronym(e.target.value)}
                spellCheck={false}
                data-testid="example-install-acronym"
              />
              <span className="form-hint">How its pipelines and other Apps name it. Never changed after.</span>
            </label>
          )}
          <ErrorAlert error={action.error} />
        </Modal>
      )}
    </div>
  );
}

/**
 * An App already installed from it, or (M74-T3) one with its App's acronym: installing it again copies it, under an
 * acronym of its own.
 */
function installedAs(example: ExampleEntry, apps: AppSummaryView[]): AppSummaryView | undefined {
  const acronym = example.app ? appAcronym(example.app) : null;
  return apps.find((a) => a.example === example.id) ?? apps.find((a) => a.acronym === acronym);
}

/** What Install adds and what is left to do after, in the dialog that asks first. */
function InstallSummary({ example, setup, installed }: Readonly<{ example: ExampleEntry; setup: SetupView | null; installed?: AppSummaryView }>) {
  const types = Object.keys(example.app?.types ?? {});
  const todo = [
    ...example.needs.filter((need) => need.kind === "entities" || setup === null || !needMet(need, setup)).map((need) => need.label),
    ...example.slots.map((slot) => `choose ${slot}`),
  ];
  return (
    <div data-testid="example-install-summary">
      <p className="text-secondary">{example.description}</p>
      {installed && (
        <div className="alert alert-warning" data-testid="example-install-copy">
          You have {installed.name} already: this installs a second one, under names of its own.
        </div>
      )}
      <div className="fw-bold mb-1">It adds</div>
      <ul className="mb-3">
        <li>
          the App {example.app?.title ?? example.name}
          {types.length > 0 && `, keeping ${types.join(", ")}`}
        </li>
        <li>
          {example.pipelines.length === 1 ? "its pipeline" : `its ${example.pipelines.length} pipelines`}:{" "}
          {example.pipelines.map((p) => p.name).join(", ")}
        </li>
      </ul>
      <p className="mb-2">
        Its pipelines start <strong>off</strong>: nothing runs by itself, and nothing is sent, until you try them and switch them on.
      </p>
      {todo.length > 0 && <p className="mb-2">Left to set up after, on its page: {todo.join(", ")}.</p>}
      <p className="text-secondary small mb-0">Changed your mind later? Delete on its page removes it with its pipelines.</p>
    </div>
  );
}

function ExampleCard({
  example,
  setup,
  installed,
  busy,
  onInstall,
}: Readonly<{ example: ExampleEntry; setup: SetupView | null; installed?: AppSummaryView; busy: boolean; onInstall: () => void }>) {
  const [showMap, setShowMap] = useState(false);
  const map = showMap && example.app ? appMap(example.app, example.pipelines, {}) : null;
  return (
    <div className={example.starter ? "col-12" : "col-md-6"}>
      <div className={`card h-100 ${example.starter ? "border-primary" : ""}`} data-testid="example-card" data-example={example.id}>
        <div className="card-body">
          <div className="d-flex align-items-center gap-2 mb-1">
            {example.starter && <IconSparkles size={18} className="text-primary" />}
            <h3 className="card-title mb-0">{example.name}</h3>
            {example.starter && !installed && <span className="badge bg-primary-lt">start here</span>}
            {installed && (
              <span className="badge bg-success-lt" data-testid="example-installed">
                installed
              </span>
            )}
          </div>
          <div className="text-secondary mb-2">{example.description}</div>
          <div className="small mb-1 fw-bold">What it needs</div>
          {example.needs.length === 0 && example.slots.length === 0 ? (
            <div className="small text-success mb-2" data-testid="example-needs">
              <IconCheck size={14} className="me-1" />
              Nothing: it works as it is.
            </div>
          ) : (
            <ul className="list-unstyled small mb-2" data-testid="example-needs">
              {example.needs.map((need) => {
                // Entities are added after installing; the rest may be set up already.
                const met = setup !== null && need.kind !== "entities" && needMet(need, setup);
                // Set up, but refused the last time (a password Gmail no longer takes).
                const failing = need.kind === "email" ? setup?.emailProblem : null;
                return (
                  <li key={need.label} className="d-flex align-items-center gap-1 flex-wrap" data-met={met}>
                    {met ? (
                      <IconCheck size={14} className="text-success" />
                    ) : (
                      <IconX size={14} className={failing ? "text-danger" : "text-secondary"} />
                    )}
                    {need.label}
                    {met && <span className="text-success">(set up)</span>}
                    {failing && (
                      <span className="text-danger" data-testid="example-need-problem" title={failing}>
                        (set up, but the last mail read failed: check the password on Credentials)
                      </span>
                    )}
                  </li>
                );
              })}
              {/* M50: chosen when it is installed: which of your credentials, and what you type. */}
              {example.slots.map((slot) => (
                <li key={`slot:${slot}`} className="d-flex align-items-center gap-1" data-testid="example-slot">
                  <IconKey size={14} className="text-secondary" />
                  You choose: {slot}
                </li>
              ))}
            </ul>
          )}
          <div className="small text-secondary">
            {example.pipelines.length === 1 ? "Its pipeline: " : "Its pipelines: "}
            {example.pipelines.map((p) => p.name).join(", ")}
          </div>
          {map && (
            <div className="mt-3">
              <AppMap appId="" map={map} preview />
            </div>
          )}
        </div>
        <div className="card-footer d-flex gap-2">
          <button type="button" className="btn btn-sm" onClick={() => setShowMap(!showMap)} data-testid="example-map">
            <IconMap size={16} className="me-1" />
            {showMap ? "Hide its map" : "See its map"}
          </button>
          {installed && (
            <Link to={`/apps/${installed.appId}`} className="btn btn-primary btn-sm ms-auto" data-testid="example-open">
              Open {installed.name}
            </Link>
          )}
          <button
            type="button"
            className={`btn btn-sm ${installed ? "" : "btn-primary ms-auto"}`}
            disabled={busy}
            onClick={onInstall}
            title={installed ? `You have ${installed.name}: this installs a second one, under names of its own` : undefined}
            data-testid="example-install"
          >
            <IconDownload size={16} className="me-1" />
            {installed ? "Install a copy" : "Install"}
          </button>
        </div>
      </div>
    </div>
  );
}
