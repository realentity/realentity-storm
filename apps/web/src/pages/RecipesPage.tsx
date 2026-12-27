import { acronymFromTitle, type RecipeIdentityView, type RecipeSummaryView } from "@realentity/storm-shared";
import { IconAlertTriangle, IconDownload, IconFileImport, IconLoader2, IconPencil, IconPlayerPlay, IconSchool } from "@tabler/icons-react";
import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { toast } from "react-toastify";
import { stringify } from "yaml";
import { Empty, ErrorAlert, Json, Loading, Modal, PageHeader } from "../components/ui";
import { api } from "../lib/endpoints";
import { formatDateTime } from "../lib/format";
import { useAction, useLoad } from "../lib/use-load";

/**
 * Site recipes (docs/design.md §2.4): how browser.extract reads a site's list, versioned. Taught in the live browser
 * (teach mode) or imported; a recipe whose page changed is marked broken until it works again or is taught anew. M74-T6c2:
 * a recipe has a title (for people), an acronym (how pipelines name it) and the site it reads, fixed when it is made.
 */
export function RecipesPage() {
  const recipes = useLoad(() => api.recipes.list(), [], (signal) => signal.type === "run");
  /** Teach: a new recipe (null), or the next version of one. */
  const [teaching, setTeaching] = useState<{ recipe: RecipeIdentityView | null } | null>(null);
  const [importing, setImporting] = useState(false);

  return (
    <>
      <PageHeader
        title="Recipes"
        pretitle="How sites are read"
        actions={
          <>
            <button type="button" className="btn" onClick={() => setImporting(true)}>
              <IconFileImport size={18} className="me-1" />
              Import
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setTeaching({ recipe: null })} data-testid="teach">
              <IconSchool size={18} className="me-1" />
              Teach
            </button>
          </>
        }
      />
      <p className="text-secondary">
        <code>browser.extract</code> reads a site's list (job ads, a shop's search results) with its latest recipe, headless and without an LLM.
        To teach one, the live browser opens the site, you show it the list, and the LLM writes the selectors once; you check what it reads
        before it is saved. To watch one product's price, no recipe is needed: <code>page.data</code> reads a product page's own data (the Prices App).
      </p>
      <ErrorAlert error={recipes.error} />
      {!recipes.data && recipes.loading && <Loading />}
      {recipes.data?.length === 0 && <Empty>No recipes yet.</Empty>}
      {recipes.data && recipes.data.length > 0 && (
        <div className="card">
          <div className="table-responsive">
            <table className="table table-vcenter card-table" data-testid="recipes">
              <thead>
                <tr>
                  <th>Recipe</th>
                  <th>Site</th>
                  <th>Version</th>
                  <th>Health</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {recipes.data.map((recipe) => (
                  <tr key={recipe.recipeId}>
                    <td>
                      <Link to={`/recipes/${recipe.acronym}`}>{recipe.title}</Link> <code data-testid="recipe-acronym">{recipe.acronym}</code>
                    </td>
                    <td>{recipe.site}</td>
                    <td>v{recipe.version}</td>
                    <td>
                      <Health recipe={recipe} />
                      {recipe.proposedAt && (
                        <div className="small">
                          <Link to={`/recipes/${recipe.acronym}`}>A fix is proposed: check it</Link>
                        </div>
                      )}
                    </td>
                    <td className="text-end">
                      <button type="button" className="btn btn-sm" onClick={() => setTeaching({ recipe })}>
                        Teach again
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {teaching && <TeachRecipe recipe={teaching.recipe} onClose={() => setTeaching(null)} />}
      {importing && (
        <ImportRecipe
          onClose={() => setImporting(false)}
          onSaved={() => {
            setImporting(false);
            recipes.reload();
          }}
        />
      )}
    </>
  );
}

function Health({ recipe }: { recipe: Pick<RecipeSummaryView, "brokenAt" | "brokenReason" | "lastVerifiedAt" | "lastItemsAt" | "quiet"> }) {
  if (recipe.brokenAt) {
    return (
      <span className="text-danger" title={recipe.brokenReason ?? undefined}>
        <IconAlertTriangle size={16} className="me-1" />
        Broken since {formatDateTime(recipe.brokenAt)}
        {recipe.brokenReason && <div className="small">{recipe.brokenReason}</div>}
      </span>
    );
  }
  if (recipe.quiet) {
    return (
      <span className="text-warning" title="Only its &quot;no results&quot; page for a week: the site may have changed">
        <IconAlertTriangle size={16} className="me-1" />
        Nothing found {recipe.lastItemsAt ? `since ${formatDateTime(recipe.lastItemsAt)}` : "yet"}
        <div className="small text-secondary">Its &quot;no results&quot; page every time: teach it again if the site changed.</div>
      </span>
    );
  }
  return recipe.lastVerifiedAt ? (
    <span className="text-success">Worked {formatDateTime(recipe.lastVerifiedAt)}</span>
  ) : (
    <span className="text-secondary">Not run yet</span>
  );
}

const RECIPE_ORDER = ["url", "params", "item", "fields", "key", "empty", "next", "detail", "maxPages", "delayMs"];
const FIELD_ORDER = ["selector", "attr", "required"];
const NEXT_ORDER = ["kind", "selector", "url", "start"];
const DETAIL_ORDER = ["link", "fields"];

/** `keys` first, in that order, then the rest as they are (the database keeps no order). */
function ordered(value: unknown, keys: string[]): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const entries = Object.entries(value as Record<string, unknown>);
  const rank = (key: string) => (keys.includes(key) ? keys.indexOf(key) : keys.length);
  return Object.fromEntries(entries.sort(([a], [b]) => rank(a) - rank(b)));
}

/** A recipe as the YAML it is imported and edited as, its keys in the order of recipes/example-jobs.yaml. */
function recipeYaml(recipe: unknown): string {
  const orderFields = (fields: unknown) =>
    fields && typeof fields === "object"
      ? Object.fromEntries(Object.entries(fields as Record<string, unknown>).map(([field, spec]) => [field, ordered(spec, FIELD_ORDER)]))
      : fields;
  const top = ordered(recipe, RECIPE_ORDER) as Record<string, unknown> | null;
  if (top && typeof top === "object") {
    top.fields = orderFields(top.fields);
    if (top.next) top.next = ordered(top.next, NEXT_ORDER);
    if (top.detail && typeof top.detail === "object") {
      const detail = ordered(top.detail, DETAIL_ORDER) as Record<string, unknown>;
      top.detail = { ...detail, fields: orderFields(detail.fields) };
    }
  }
  return stringify(top, { lineWidth: 0 });
}

/** Saves a recipe as `<acronym>.yaml`, ready to import elsewhere. */
function downloadYaml(acronym: string, recipe: unknown) {
  const blob = new Blob([recipeYaml(recipe)], { type: "application/yaml" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${acronym}.yaml`;
  link.click();
  URL.revokeObjectURL(link.href);
}

const FINISHED = new Set(["DONE", "FAILED", "ABORTED"]);
/** The item pages a Try opens for a recipe with a detail section (the api's TRY_DETAILS). */
const TRY_DETAILS = 5;

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The latest version's params, with their descriptions and defaults (a recipe the page can't read: none). */
function paramsOf(recipe: unknown): [string, { description?: string; default?: string }][] {
  const params = (recipe as { params?: unknown } | null)?.params;
  return params && typeof params === "object" ? Object.entries(params as Record<string, { description?: string; default?: string }>) : [];
}

/** A recipe's address with its params shown as <name> ("…/s/{query}" → "…/s/<query>"), as the pages explain them. */
function shownAddress(template: string): string {
  return template.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, "<$1>");
}

/** The address a search opens: each param filled with its value (or default) URL-encoded, the rest left as <name>. */
function filledAddress(template: string, values: Record<string, string>, params: Record<string, { default?: string }>): string {
  return template.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (_, param: string) => {
    const value = values[param]?.trim() || params[param]?.default;
    return value ? encodeURIComponent(value) : `<${param}>`;
  });
}

/**
 * The search results page as a template: each param's value, found in the address, becomes <name>. Values not in the
 * address are returned apart, to say so before teaching.
 */
function addressTemplate(url: string, pairs: [string, string][]): { template: string; missing: string[] } {
  let template = url;
  const missing: string[] = [];
  for (const [param, value] of pairs) {
    const found = [value, encodeURIComponent(value)].find((candidate) => template.includes(candidate));
    if (found) template = template.replace(found, `<${param}>`);
    else missing.push(param);
  }
  return { template, missing };
}

/** "query=fjallraven-jacket, category=net" as pairs; lines or commas between them. */
function paramPairs(text: string): [string, string][] {
  return text
    .split(/[\n,]/)
    .map((line) => line.split("=").map((part) => part.trim()))
    .filter((pair): pair is [string, string] => pair.length === 2 && pair[0] !== "" && pair[1] !== "");
}

/**
 * Try: a dry run with the latest version and the params given here, its items shown in place. It reads the site as a
 * run does, and changes nothing: the recipe isn't marked as working or broken, and nobody is told.
 */
function TryRecipe({ acronym, recipe, version }: Readonly<{ acronym: string; recipe: unknown; version: number }>) {
  const params = paramsOf(recipe);
  const shape = recipe as { url?: string; fields?: Record<string, unknown>; detail?: { fields?: Record<string, unknown> } } | null;
  const address = typeof shape?.url === "string" ? shape.url : null;
  const fields = [...Object.keys(shape?.fields ?? {}), ...Object.keys(shape?.detail?.fields ?? {})];
  const [values, setValues] = useState<Record<string, string>>({});
  const [maxItems, setMaxItems] = useState(50);
  const [runId, setRunId] = useState<string | null>(null);
  const action = useAction();
  const run = useLoad(
    () => (runId ? api.runs.get(runId) : Promise.resolve(null)),
    [runId],
    (signal) => runId !== null && (signal.type === "run" || signal.type === "step") && signal.runId === runId,
  );
  const tried = run.data ?? null;
  const running = runId !== null && (!tried || !FINISHED.has(tried.status));
  const step = tried?.steps.find((s) => s.stepKey === "read");
  // With a detail section, the first items' own pages were opened too: their items have those fields.
  const details = tried?.steps.find((s) => s.stepKey === "details");
  const read = step?.status === "DONE" ? (step.output as { items: Record<string, string>[]; pages: number }) : null;
  const detailed = details?.status === "DONE" ? (details.output as { items: Record<string, string>[]; opened: number; found: number }) : null;
  const output = read && detailed ? { ...read, items: detailed.items } : read;
  const screenshot = tried?.artifacts.find((a) => a.kind === "screenshot");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const filled = Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim() !== ""));
    const started = await action.run(() => api.recipes.try(acronym, { params: filled, maxItems }));
    if (started) setRunId(started.runId);
  };

  return (
    <form className="card mb-3" data-testid="try-recipe" onSubmit={(e) => void submit(e)}>
      <div className="card-header">
        <h3 className="card-title">Try v{version}</h3>
      </div>
      <div className="card-body">
        <p className="text-secondary small">
          Reads the list now, as a run would, and shows what it finds{shape?.detail ? `, with the detail fields of the first ${TRY_DETAILS} items` : ""}. It changes nothing: the recipe isn&apos;t marked as working or broken,
          nobody is told, and the agent doesn&apos;t step in when it doesn&apos;t match. It still opens the site, at the recipe&apos;s pace.
        </p>
        {address && (
          <p className="small mb-2" data-testid="try-address">
            The recipe reads <code>{shownAddress(address)}</code>
            {params.length > 0 && (
              <>
                : a pipeline gives {params.length === 1 ? "the value" : "the values"} of {params.map(([param], i) => (
                  <span key={param}>
                    {i > 0 && (i === params.length - 1 ? " and " : ", ")}
                    <code>&lt;{param}&gt;</code>
                  </span>
                ))}{" "}
                for each search (its <code>params</code>), and so do you here
              </>
            )}
            .
          </p>
        )}
        <ErrorAlert error={action.error} />
        <div className="row g-2 align-items-start">
          {params.map(([param, spec]) => (
            <div className="col-sm-6 col-lg-4" key={param}>
              <label className={`form-label${spec.default === undefined ? " required" : ""}`} htmlFor={`try-${param}`}>
                {param}
              </label>
              <input
                id={`try-${param}`}
                className="form-control"
                placeholder={spec.default ?? ""}
                value={values[param] ?? ""}
                onChange={(e) => setValues({ ...values, [param]: e.target.value })}
                required={spec.default === undefined}
              />
              <div className="form-hint">
                {spec.description ? `${spec.description.replace(/\.$/, "")}. ` : ""}Goes in place of <code>&lt;{param}&gt;</code>
                {spec.default !== undefined ? `; left empty: ${spec.default}` : ""}.
              </div>
            </div>
          ))}
          <div className="col-sm-4 col-lg-2">
            <label className="form-label" htmlFor="try-max-items">
              Items at most
            </label>
            <input
              id="try-max-items"
              type="number"
              className="form-control"
              min={1}
              max={200}
              value={maxItems}
              onChange={(e) => setMaxItems(Number(e.target.value))}
            />
            <div className="form-hint">Try stops after this many items, over all pages (1 to 200).</div>
          </div>
          <div className="col-auto">
            <div className="form-label invisible" aria-hidden="true">
              Try
            </div>
            <button type="submit" className="btn btn-primary" disabled={action.busy || running}>
              {running ? <IconLoader2 size={18} className="me-1" /> : <IconPlayerPlay size={18} className="me-1" />}
              {running ? "Reading…" : "Try"}
            </button>
          </div>
        </div>
        {address && params.length > 0 && (
          <p className="small text-secondary mt-2 mb-0" data-testid="try-opens">
            Opens <code>{filledAddress(address, values, Object.fromEntries(params))}</code>
          </p>
        )}
      </div>
      {tried && FINISHED.has(tried.status) && (
        <div className="card-body border-top" data-testid="try-result">
          {output && (
            <>
              <p>
                {output.items.length === 0
                  ? `Nothing found on ${count(output.pages, "page")}: its "no results" page. Try a broader search.`
                  : `${count(output.items.length, "item")} on ${count(output.pages, "page")}.`}
                {detailed && ` Details from ${detailed.found} of the first ${count(detailed.opened, "item page")}.`}{" "}
                <Link to={`/runs/${tried.runId}`}>The run</Link>
              </p>
              {details?.status === "FAILED" && <div className="alert alert-warning">{details.error}</div>}
              {output.items.length > 0 && (
                <div className="table-responsive" style={{ maxHeight: 480 }}>
                  <table className="table table-sm table-vcenter" data-testid="try-items">
                    <thead>
                      <tr>
                        {fields.map((field) => (
                          <th key={field}>{field}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {output.items.map((item, index) => (
                        <tr key={`${index}-${item.url ?? ""}`}>
                          {fields.map((field) => (
                            <td key={field} className="text-break">
                              {field === "url" && item[field] ? (
                                <a href={item[field]} target="_blank" rel="noreferrer noopener">
                                  {item[field]}
                                </a>
                              ) : (
                                (item[field] ?? <span className="text-secondary">—</span>)
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
          {!output && (
            <>
              <div className="text-danger mb-2">
                {step?.error ?? `The try ended ${tried.status.toLowerCase()}.`} <Link to={`/runs/${tried.runId}`}>The run</Link>
              </div>
              {screenshot && <img src={api.artifactUrl(screenshot.artifactId)} alt="The page as the recipe saw it" className="img-fluid border rounded" />}
            </>
          )}
        </div>
      )}
    </form>
  );
}

/** One recipe's versions, newest first: each one as YAML, editable into the next version. */
export function RecipePage() {
  const { acronym = "" } = useParams();
  const recipe = useLoad(() => api.recipes.get(acronym), [acronym], (signal) => signal.type === "run");
  const action = useAction();
  const [editing, setEditing] = useState<{ from: number; source: string } | null>(null);
  const [teaching, setTeaching] = useState(false);
  const latest = recipe.data?.versions[0];
  const decide = async (approve: boolean) => {
    const saved = await action.run(() => (approve ? api.recipes.approveFix(acronym) : api.recipes.discardFix(acronym)));
    if (!saved) return;
    toast.success(approve ? `Saved as v${saved.versions[0].version}` : "Fix discarded");
    recipe.reload();
  };
  const saveEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing) return;
    const saved = await action.run(() => api.recipes.import({ acronym, source: editing.source }));
    if (!saved) return;
    toast.success(`Saved as v${saved.versions[0].version}`);
    setEditing(null);
    recipe.reload();
  };
  return (
    <>
      <PageHeader
        title={
          <>
            {recipe.data?.title ?? acronym} <code data-testid="recipe-acronym">{acronym}</code>
          </>
        }
        pretitle={<Link to="/recipes">Recipes</Link>}
        actions={
          <button type="button" className="btn" onClick={() => setTeaching(true)}>
            <IconSchool size={18} className="me-1" />
            Teach again
          </button>
        }
      />
      {recipe.data && (
        <p className="text-secondary" data-testid="recipe-site">
          Reads <strong>{recipe.data.site}</strong> only: a recipe&apos;s site is set when it is made and never changes. Pipelines name it{" "}
          <code>{acronym}</code>.
        </p>
      )}
      <ErrorAlert error={recipe.error ?? (editing ? undefined : action.error)} />
      {teaching && recipe.data && <TeachRecipe recipe={recipe.data} onClose={() => setTeaching(false)} />}
      {editing && latest && (
        <form className="card mb-3 border-primary" data-testid="recipe-editor" onSubmit={(e) => void saveEdit(e)}>
          <div className="card-header">
            <h3 className="card-title">
              Edit {editing.from === latest.version ? `v${editing.from}` : `from v${editing.from}`}
            </h3>
          </div>
          <div className="card-body">
            <ErrorAlert error={action.error} />
            <label className="form-label" htmlFor="recipe-source">
              Recipe (YAML)
            </label>
            <textarea
              id="recipe-source"
              className="form-control font-monospace"
              rows={Math.min(30, Math.max(12, editing.source.split("\n").length + 2))}
              value={editing.source}
              onChange={(e) => setEditing({ ...editing, source: e.target.value })}
              spellCheck={false}
              required
            />
            <div className="form-hint">
              Checked before it is saved, like an import. Saved as v{latest.version + 1}, which runs use from then on; the versions before it stay.
            </div>
          </div>
          <div className="card-footer d-flex gap-2 justify-content-end">
            <button
              type="button"
              className="btn"
              onClick={() => {
                action.clearError();
                setEditing(null);
              }}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={action.busy}>
              Save as v{latest.version + 1}
            </button>
          </div>
        </form>
      )}
      {!recipe.data && recipe.loading && <Loading />}
      {latest?.proposed != null && (
        <div className="card mb-3 border-warning" data-testid="proposed-fix">
          <div className="card-header">
            <h3 className="card-title">A fix for v{latest.version}, proposed by the agent</h3>
            <div className="card-actions small text-secondary">
              {latest.proposedInRunId && <Link to={`/runs/${latest.proposedInRunId}`}>found</Link>} {latest.proposedAt && formatDateTime(latest.proposedAt)}
            </div>
          </div>
          <div className="card-body">
            <p className="text-secondary">
              v{latest.version} stopped matching the page; this recipe read it again and runs read with it until you decide. Approved, it is saved
              as v{latest.version + 1}.
            </p>
            <Json value={recipeYaml(latest.proposed)} />
          </div>
          <div className="card-footer d-flex gap-2 justify-content-end">
            <button type="button" className="btn btn-outline-danger" disabled={action.busy} onClick={() => void decide(false)}>
              Discard
            </button>
            <button type="button" className="btn btn-primary" disabled={action.busy} onClick={() => void decide(true)} data-testid="approve-fix">
              Save as v{latest.version + 1}
            </button>
          </div>
        </div>
      )}
      {latest && <TryRecipe key={latest.version} acronym={acronym} recipe={latest.recipe} version={latest.version} />}
      {recipe.data?.versions.map((version, index) => (
        <div className="card mb-3" key={version.version}>
          <div className="card-header">
            <h3 className="card-title">
              v{version.version}
              {index === 0 && <span className="badge bg-blue-lt ms-2">in use</span>}
            </h3>
            <div className="card-actions d-flex align-items-center gap-2">
              <span className="small text-secondary">
                {version.taughtInRunId ? <Link to={`/runs/${version.taughtInRunId}`}>taught</Link> : "imported or edited"} {formatDateTime(version.dateCreated)}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => downloadYaml(acronym, version.recipe)}
                title="This version as a YAML file, to import elsewhere"
                aria-label={`Download v${version.version}`}
              >
                <IconDownload size={16} />
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  action.clearError();
                  setEditing({ from: version.version, source: recipeYaml(version.recipe) });
                  window.scrollTo({ top: 0 });
                }}
              >
                <IconPencil size={16} className="me-1" />
                {index === 0 ? "Edit" : "Edit from here"}
              </button>
            </div>
          </div>
          <div className="card-body">
            <div className="mb-2">
              <Health recipe={version} />
            </div>
            <Json value={recipeYaml(version.recipe)} />
          </div>
        </div>
      ))}
    </>
  );
}

/** What a list holds: the fields teach mode reads, what each one is, and an example to start from. */
const KINDS = {
  jobs: {
    label: "Job ads",
    fields: ["url", "title", "company", "location", "posted"],
    explain: "url (the ad's link, it identifies the ad), title, company, location, posted (the date shown).",
    example: { title: "Job board", url: "https://jobs.example.com/jobs/net/", params: "category=net", hint: "Leave out the promoted ads at the top." },
  },
  products: {
    label: "Products",
    fields: ["url", "title", "price"],
    explain: "url (the product's link, it identifies the product), title (brand and name), price (the current price; text like € 129,95 is fine).",
    example: {
      title: "Bergfreunde search",
      url: "https://www.bergfreunde.eu/s/fjallraven-jacket",
      params: "query=fjallraven-jacket",
      hint: "The current selling price, not the crossed-out one. Leave out the recommended products below the list.",
    },
  },
  other: { label: "Something else", fields: [], explain: "", example: null },
} as const;
type Kind = keyof typeof KINDS;

/**
 * Starts teach mode and opens its run, where the live browser waits for the user. M74-T6c2: the next version of
 * `recipe` (its address on its site), or a new recipe: its title, its acronym as chosen or made from the title.
 */
function TeachRecipe({ recipe, onClose }: { recipe: RecipeIdentityView | null; onClose: () => void }) {
  const navigate = useNavigate();
  const [kind, setKind] = useState<Kind>("jobs");
  const [title, setTitle] = useState("");
  const [acronym, setAcronym] = useState("");
  const [url, setUrl] = useState(recipe ? `https://${recipe.site}/` : "");
  const [params, setParams] = useState("");
  const [fields, setFields] = useState("");
  const [hint, setHint] = useState("");
  const action = useAction();
  const example = KINDS[kind].example;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const pairs = paramPairs(params);
    const chosen = kind === "other" ? fields.split(/[\s,]+/).filter(Boolean) : [...KINDS[kind].fields];
    const started = await action.run(() =>
      api.recipes.teach({
        ...(recipe ? { acronym: recipe.acronym } : { title: title.trim(), ...(acronym.trim() ? { acronym: acronym.trim() } : {}) }),
        url: url.trim(),
        params: Object.fromEntries(pairs),
        fields: chosen,
        hint: hint.trim() || undefined,
      }),
    );
    if (!started) return;
    toast.info("Teach mode started: the live browser waits for you on the run page");
    void navigate(`/runs/${started.runId}`);
  };
  const fillExample = () => {
    if (!example) return;
    if (!recipe) setTitle(example.title);
    setUrl(example.url);
    setParams(example.params);
    setHint(example.hint);
  };

  return (
    <Modal
      title={recipe ? `Teach ${recipe.title} again` : "Teach a recipe"}
      size="lg"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="teach-form" className="btn btn-primary" disabled={action.busy}>
            Open the live browser
          </button>
        </>
      }
    >
      <ErrorAlert error={action.error} />
      <ol className="text-secondary small ps-3" data-testid="teach-steps">
        <li>The run page opens, with the live browser on the list address.</li>
        <li>
          There, bring the page to the list: accept the cookie banner, search, set filters. Then press <strong>Continue</strong>.
        </li>
        <li>
          The LLM writes the recipe and it is checked on the page; what it reads is outlined. Right: press <strong>Continue</strong> again to save
          it. Wrong: <strong>Abort</strong>.
        </li>
      </ol>
      <p className="text-secondary small">
        Teach on a search with several results (a broad one is best): pipelines set the search themselves, through the params. Teaching usually
        costs a few cents, a retry a fraction of that; runs with the recipe cost nothing.
      </p>
      <form id="teach-form" onSubmit={(e) => void submit(e)}>
        <div className="mb-3">
          <label className="form-label" htmlFor="teach-kind">
            The list holds
          </label>
          <div className="d-flex gap-2">
            <select id="teach-kind" className="form-select" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
              {Object.entries(KINDS).map(([key, value]) => (
                <option key={key} value={key}>
                  {value.label}
                </option>
              ))}
            </select>
            {example && (
              <button type="button" className="btn text-nowrap" onClick={fillExample}>
                Fill in an example
              </button>
            )}
          </div>
          {kind === "other" ? (
            <>
              <input
                id="teach-fields"
                className="form-control mt-2"
                placeholder="url, title, date"
                value={fields}
                onChange={(e) => setFields(e.target.value)}
                aria-label="Fields"
                required
              />
              <div className="form-hint">The fields to read, comma-separated; url (the item&apos;s link) identifies each item.</div>
            </>
          ) : (
            <div className="form-hint">Reads {KINDS[kind].explain}</div>
          )}
        </div>
        {recipe ? (
          <p className="mb-3" data-testid="teach-recipe">
            The next version of <strong>{recipe.title}</strong> <code>{recipe.acronym}</code>, on <strong>{recipe.site}</strong>: the address
            below is on that site.
          </p>
        ) : (
          <RecipeNaming title={title} acronym={acronym} setTitle={setTitle} setAcronym={setAcronym} placeholder={example?.title} idPrefix="teach" />
        )}
        <div className="mb-3">
          <label className="form-label required" htmlFor="teach-url">
            Search results page
          </label>
          <input
            id="teach-url"
            className="form-control"
            placeholder={example?.url ?? "https://site.com/search?q=jacket"}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            required
          />
          <div className="form-hint">
            The address of one search&apos;s results, copied from your browser after you searched the site (or opened a category). The live
            browser starts there.
          </div>
        </div>
        <div className="mb-3">
          <label className="form-label" htmlFor="teach-params">
            Params
          </label>
          <input
            id="teach-params"
            className="form-control"
            placeholder={example?.params ?? "query=jacket"}
            value={params}
            onChange={(e) => setParams(e.target.value)}
          />
          <div className="form-hint">
            <p className="mb-1">
              The parts of the address that change from one search to the next, as <code>name=value</code> (several: comma-separated). The
              value is written exactly as it is in the address; the name is yours. The recipe keeps the address with <code>&lt;name&gt;</code>{" "}
              in place of the value, and each pipeline gives its own values: one recipe, many searches.
            </p>
            <pre className="small mb-1 p-2" data-testid="teach-params-examples">
              {`https://www.bergfreunde.eu/s/fjallraven-jacket
  is https://www.bergfreunde.eu/s/<query>
  where <query>=fjallraven-jacket   → query=fjallraven-jacket

https://jobs.example.com/jobs/net/?seniority=senior
  is https://jobs.example.com/jobs/<category>/?seniority=<seniority>
  where <category>=net, <seniority>=senior   → category=net, seniority=senior`}
            </pre>
            <p className="mb-0">
              A pipeline with <code>query: tent</code> then reads <code>https://www.bergfreunde.eu/s/tent</code>. No params: the recipe always
              reads this one page.
            </p>
          </div>
          {url.trim() !== "" && <TeachPreview url={url.trim()} pairs={paramPairs(params)} />}
        </div>
        <div>
          <label className="form-label" htmlFor="teach-hint">
            Hint for the LLM
          </label>
          <textarea
            id="teach-hint"
            className="form-control"
            rows={2}
            placeholder={example?.hint ?? "What to read or leave out"}
            value={hint}
            onChange={(e) => setHint(e.target.value)}
          />
          <div className="form-hint">Optional: what to leave out (ads, recommendations), or which of two prices is the right one.</div>
        </div>
      </form>
    </Modal>
  );
}

/** What the recipe will keep of the search results page, from the address and params typed so far. */
function TeachPreview({ url, pairs }: Readonly<{ url: string; pairs: [string, string][] }>) {
  const { template, missing } = addressTemplate(url, pairs);
  return (
    <div className="small mt-2" data-testid="teach-preview">
      {pairs.length === 0 ? (
        <span className="text-secondary">
          Read as <code>{url}</code>: always this page.
        </span>
      ) : (
        <span>
          Read as <code>{template}</code>
        </span>
      )}
      {missing.map((param) => (
        <div key={param} className="text-danger">
          The value of <code>{param}</code> isn&apos;t in the address: write it exactly as the address has it.
        </div>
      ))}
    </div>
  );
}

/**
 * M74-T6c2: a new recipe's title (for people) and its acronym (how pipelines name it, never changed), made from the
 * title when left empty. The site is its address's host, fixed from then on.
 */
function RecipeNaming({
  title,
  acronym,
  setTitle,
  setAcronym,
  placeholder,
  idPrefix,
}: Readonly<{ title: string; acronym: string; setTitle: (v: string) => void; setAcronym: (v: string) => void; placeholder?: string; idPrefix: string }>) {
  const proposed = acronymFromTitle(title) ?? "jobs_search";
  return (
    <div className="row g-2 mb-3">
      <div className="col-sm-7">
        <label className="form-label required" htmlFor={`${idPrefix}-title`}>
          Title
        </label>
        <input
          id={`${idPrefix}-title`}
          className="form-control"
          placeholder={placeholder ?? "Job board"}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          required
        />
      </div>
      <div className="col-sm-5">
        <label className="form-label" htmlFor={`${idPrefix}-acronym`}>
          Acronym
        </label>
        <input id={`${idPrefix}-acronym`} className="form-control" placeholder={proposed} value={acronym} onChange={(e) => setAcronym(e.target.value)} />
      </div>
      <div className="form-hint">
        Pipelines name it by its acronym (<code>recipes: [{acronym.trim() || proposed}]</code>), which never changes. It only ever opens pages on
        the site of its address, set now and never changed.
      </div>
    </div>
  );
}

/** A new recipe from YAML (its title, its acronym as chosen or made from the title); a recipe's next version is its page's Edit. */
function ImportRecipe({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [title, setTitle] = useState("");
  const [acronym, setAcronym] = useState("");
  const [source, setSource] = useState("");
  const action = useAction();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const saved = await action.run(() => api.recipes.import({ title: title.trim(), ...(acronym.trim() ? { acronym: acronym.trim() } : {}), source }));
    if (!saved) return;
    toast.info(`Saved ${saved.title} v${saved.versions[0].version}`);
    onSaved();
  };
  return (
    <Modal
      title="Import a recipe"
      size="lg"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="import-form" className="btn btn-primary" disabled={action.busy}>
            Save
          </button>
        </>
      }
    >
      <ErrorAlert error={action.error} />
      <form id="import-form" onSubmit={(e) => void submit(e)}>
        <RecipeNaming title={title} acronym={acronym} setTitle={setTitle} setAcronym={setAcronym} idPrefix="import" />
        <label className="form-label required" htmlFor="import-source">
          Recipe (YAML or JSON)
        </label>
        <textarea
          id="import-source"
          className="form-control font-monospace"
          rows={14}
          value={source}
          onChange={(e) => setSource(e.target.value)}
          required
          spellCheck={false}
        />
      </form>
    </Modal>
  );
}
