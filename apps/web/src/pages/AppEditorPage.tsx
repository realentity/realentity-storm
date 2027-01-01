import {
  categoriesInUse,
  checkAppSource,
  setButtonRuns,
  tabOf,
  type AppCheckView,
  type AppDesignerTab,
  type AppDraftConflictView,
  type AppIssue,
  type AppUsedByView,
  type AppDefinition,
  type ReferenceConflictView,
} from "@realentity/storm-shared";
import { IconAlertTriangle, IconArrowBackUp, IconCircleCheck, IconDeviceFloppy, IconFile, IconLoader2 } from "@tabler/icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "react-toastify";
import { parseDocument } from "yaml";
import { Issues } from "../components/AppIssues";
import { DataIssues } from "../components/DataIssues";
import { DraftConflict } from "../components/DraftConflict";
import { DraftTypeCard } from "../components/DraftTypeCard";
import { BuilderMarksBanner, EditorChat } from "../components/EditorChat";
import { PagesDesigner } from "../components/PagesDesigner";
import { ReferenceQuestions } from "../components/ReferenceQuestions";
import { PipelinePick, type PipelinePicks } from "../components/PipelinePick";
import { pipelineChoice } from "../lib/pipeline-choice";
import { appMarks, type BuilderMarks } from "../lib/builder-marks";
import { focusOf } from "../lib/focus";
import { savedParts } from "../lib/saved-parts";
import { StagesDesigner } from "../components/StagesDesigner";
import { AppProperties, TypesDesigner, type DesignerEdit } from "../components/TypesDesigner";
import { ErrorAlert, Loading, Modal, PageHeader } from "../components/ui";
import { UsedByList } from "../components/UsedByList";
import { APP_TEMPLATES, EMPTY_APP } from "../lib/apps";
import { agreedTo, conflictOf, type SaveAnswers } from "../lib/draft-conflict";
import { api } from "../lib/endpoints";
import { bindingsFor, NOTHING_PICKED, referenceConflictOf, withAnswers, type Picked } from "../lib/reference-conflict";
import { asObject, loose, text } from "../lib/loose-app";
import { useAction, useLoad } from "../lib/use-load";

type Tab = Exclude<AppDesignerTab, "app"> | "yaml";
const TABS: { tab: Tab; label: string; intro: string }[] = [
  { tab: "types", label: "Types", intro: "What the App keeps: a table per type, a row per field. Pipelines save entities of these types." },
  {
    tab: "stages",
    label: "Stages",
    intro: "Where each entity is (new, applied, paid…) and the moves between the states, by you or a pipeline.",
  },
  { tab: "pages", label: "Pages", intro: "How the entities are shown: each type's list in the menu, and a page for each entity." },
  { tab: "yaml", label: "YAML", intro: "The App as it is saved, with its comments: everything the other tabs show, written out." },
];

/**
 * M35: the App designer. An App's YAML is what is saved; the tabs show it as types, stages and pages, and every change
 * made on them is an edit of the YAML (its comments and order kept). It is checked while editing: its problems on their tab
 * and line, the pipelines it would break, what it changes.
 */
export function AppEditorPage() {
  const { appId } = useParams();
  const navigate = useNavigate();
  const existing = useLoad(() => (appId ? api.apps.get(appId) : Promise.resolve(null)), [appId]);
  // M72-T2: an App's draft opened here (?draft=): its latest version, what is kept in it, Save all saving it whole.
  const draftId = useSearchParams()[0].get("draft");
  const draft = useLoad(() => (draftId ? api.appDrafts.get(draftId) : Promise.resolve(null)), [draftId]);
  // M74-T4c: the App as saved, whose parts keep their acronyms (a draft's, its App's; a new App has none).
  const draftOf = draft.data?.appId ?? null;
  const savedOfDraft = useLoad(() => (draftOf ? api.apps.get(draftOf) : Promise.resolve(null)), [draftOf]);
  const [kept, setKept] = useState<string | null>(null);
  const [asked, setAsked] = useState<{ conflict: AppDraftConflictView; answers: SaveAnswers } | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("types");
  const [line, setLine] = useState<number | null>(null);
  /** What the YAML was before each of the designer's edits, for Undo (typing on the YAML tab is its own). */
  const [undo, setUndo] = useState<string[]>([]);
  const [picked, setPicked] = useState<Picked>(NOTHING_PICKED);
  const check = useCheck(source, appId, bindingsFor(picked, null)?.pipelines);
  // M38-T5: what the user is on (sent to the builder), and what its proposal changed once used here.
  const [focus, setFocus] = useState<string | undefined>(undefined);
  const [marks, setMarks] = useState<BuilderMarks | null>(null);
  const action = useAction();
  // M66-T4: a save that other Apps' uses would no longer fit asks first.
  const [asking, setAsking] = useState<{ usedBy: AppUsedByView[]; answers: SaveAnswers } | null>(null);
  // M72-T10: what a save asked first (the pipelines its buttons run), for this YAML; and what was picked or answered, by
  // id: it goes with each check and save while the YAML names the same.
  const [askedRefs, setAskedRefs] = useState<{ source: string; conflict: ReferenceConflictView; answers: SaveAnswers } | null>(null);
  const pipelines = useLoad(() => api.pipelines.list(), []);
  // Row 54: the categories the user's Apps have, offered in the designer.
  const allApps = useLoad(() => api.apps.list(), []);

  useEffect(() => {
    if (source !== null) return;
    if (!draftId) {
      if (existing.data) setSource(existing.data.source);
    } else if (draft.data) {
      setSource(draft.data.source);
      setKept(draft.data.source);
    }
  }, [existing.data, draft.data, draftId, source]);

  if ((appId || draftId) && source === null) {
    const error = existing.error ?? draft.error;
    return error ? <ErrorAlert error={error} /> : <Loading />;
  }
  if (source === null) return <StartFrom onStart={setSource} />;

  const app = loose(source);
  const errors = check.result?.errors ?? [];
  const onTab = (t: Tab) => (t === "yaml" ? errors.filter((e) => e.line !== undefined) : errors.filter((e) => tabOf(e.path) === t));
  const general = errors.filter((e) => tabOf(e.path) === "app");
  const showLine = (n: number) => {
    setTab("yaml");
    setLine(n);
  };

  const editable = parseDocument(source).errors.length === 0;
  const wide = tab === "stages" || tab === "pages";
  const edit = (change: DesignerEdit, note?: string) => {
    try {
      const next = change(source);
      if (next === source) return;
      setUndo((u) => [...u.slice(-49), source]);
      setSource(next);
      if (note) toast.info(note);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };
  const saved = savedParts((draftId ? savedOfDraft.data : existing.data)?.definition);

  const save = async (answers: SaveAnswers = {}, bindings = bindingsFor(picked, null)) => {
    setAsking(null);
    setAskedRefs(null);
    if (appId) {
      // Checked again now: the check here may be behind. What can't be saved is refused below, without asking.
      const now = await action.run(() => api.apps.check(source, appId));
      if (!now) return;
      if (now.ok && !answers.breakUses && now.usedBy.length > 0) return setAsking({ usedBy: now.usedBy, answers });
    }
    const saved = await action.run(
      () => (appId ? api.apps.save(appId, source, bindings?.pipelines) : api.apps.create(source, bindings?.pipelines)),
      (error) => {
        const conflict = referenceConflictOf(error);
        setAskedRefs(conflict && { source, conflict, answers });
      },
    );
    if (!saved) return;
    toast.success(`Saved as v${saved.version}`);
    void navigate(`/apps/${saved.appId}`);
  };
  /** M72-T2: what is here kept as the draft's next version (when it changed since). */
  const keep = async () => {
    if (!draftId || source === kept) return draft.data;
    const next = await api.appDrafts.addVersion(draftId, source);
    setKept(source);
    return next;
  };
  const keepInDraft = async () => {
    const next = await action.run(keep);
    if (next) toast.success(`Kept in the draft as version ${next.version}`);
  };
  /**
   * M72-T2: the draft saved whole (its pipelines too). The server asks first (M72-T4), once, about both: what changed
   * in the saved App since it began, and the other Apps' uses it would no longer fit. M73-T5: not the check here too,
   * whose answer could come between two clicks and ask the same in another shape.
   */
  const saveDraft = async (answers: SaveAnswers = {}) => {
    setAsked(null);
    const saved = await action.run(
      async () => {
        await keep();
        return api.appDrafts.save(draftId!, answers);
      },
      (error) => {
        const conflict = conflictOf(error);
        setAsked(conflict && { conflict, answers });
      },
    );
    if (!saved?.appId) return;
    toast.success(`Saved "${saved.name}" and ${saved.pipelines.length} pipeline(s)`);
    void navigate(`/apps/${saved.appId}`);
  };

  return (
    <>
      <PageHeader
        pretitle={existing.data ? <Link to={`/apps/${existing.data.appId}`}>{existing.data.name}</Link> : <Link to="/apps">Apps</Link>}
        title={
          draft.data
            ? `Draft: ${draft.data.name}${source === kept ? "" : ", changed here"}`
            : existing.data
              ? `Design: next is v${(existing.data.version ?? 0) + 1}`
              : `New App: ${app.title ?? "…"}`
        }
        actions={
          <div className="btn-list">
            <button
              type="button"
              className="btn"
              disabled={undo.length === 0}
              onClick={() => {
                setSource(undo.at(-1)!);
                setUndo((u) => u.slice(0, -1));
                setMarks(null);
              }}
              data-testid="undo"
            >
              <IconArrowBackUp size={18} className="me-1" />
              Undo
            </button>
            {draftId ? (
              <>
                <button type="button" className="btn" disabled={action.busy || source === kept} onClick={() => void keepInDraft()} data-testid="keep-in-draft">
                  Keep in the draft
                </button>
                <button type="button" className="btn btn-primary" disabled={action.busy || !source.trim()} onClick={() => void saveDraft()} data-testid="save-draft">
                  <IconDeviceFloppy size={18} className="me-1" />
                  Save all
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-primary"
                disabled={action.busy || !source.trim()}
                onClick={() => void save()}
                data-testid="save-app"
              >
                <IconDeviceFloppy size={18} className="me-1" />
                Save
              </button>
            )}
          </div>
        }
      />
      <div className="row g-3">
        {/* M38-T1: the diagram and the pages take the page's width; the check goes under them. */}
        <div className={wide ? "col-12" : "col-xl-8"}>
          {draft.data && (
            <div className="alert alert-info" data-testid="draft-note">
              Not saved yet: the draft of {draft.data.appId ? `"${draft.data.name}"` : `the new App "${draft.data.name}"`}, version {draft.data.version}.
              {draft.data.pipelines.length > 0 && ` Save all saves its pipelines too: ${draft.data.pipelines.join(", ")}.`} A change here is kept in
              it with Keep in the draft, and its chat goes on from there.
              {draft.data.restored && (
                <div className="mt-2" data-testid="draft-restored">
                  {draft.data.restored}
                </div>
              )}
            </div>
          )}
          {asked ? (
            <div className="mb-3">
              <DraftConflict
                conflict={asked.conflict}
                busy={action.busy}
                onSave={() => void saveDraft(agreedTo(asked.answers, asked.conflict))}
                onKeep={() => setAsked(null)}
                testId="draft-conflict"
                saveTestId="save-draft-over-changes"
              />
            </div>
          ) : askedRefs?.source === source ? (
            <div className="mb-3">
              <ReferenceQuestions
                conflict={askedRefs.conflict}
                busy={action.busy}
                action="Save"
                onAnswer={(choices) => {
                  void save(askedRefs.answers, bindingsFor(withAnswers(picked, askedRefs.conflict.questions, choices), null));
                }}
                onCancel={() => {
                  setAskedRefs(null);
                  action.clearError();
                }}
              />
            </div>
          ) : (
            <ErrorAlert error={action.error} />
          )}
          <Issues issues={general} onLine={showLine} testId="app-issues" />
          <div className="card">
            <AppProperties
              app={app}
              icon={text(asObject(rootOf(source)).icon) || "list"}
              description={text(asObject(rootOf(source)).description)}
              category={text(asObject(rootOf(source)).category)}
              categories={categoriesInUse((allApps.data ?? []).map((a) => a.category))}
              onEdit={edit}
              editable={editable}
            />
            <div className="card-header">
              <ul className="nav nav-tabs card-header-tabs" role="tablist">
                {TABS.map(({ tab: t, label }) => {
                  const count = onTab(t).length;
                  return (
                    <li key={t} className="nav-item">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={t === tab}
                        className={`nav-link ${t === tab ? "active" : ""}`}
                        onClick={() => setTab(t)}
                        data-testid={`tab-${t}`}
                      >
                        {label}
                        {count > 0 && <span className="badge bg-red-lt ms-2">{count}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
            <div className="card-body py-2 border-bottom small text-secondary" data-testid="tab-intro">
              {TABS.find((t) => t.tab === tab)?.intro} The tabs and the YAML are the same App: a change on one is on the other, and Undo
              takes back the tabs' changes.
            </div>
            {marks && (
              <div className="card-body pb-0">
                <BuilderMarksBanner marks={marks} onClear={() => setMarks(null)} />
              </div>
            )}
            {tab === "types" && (
              <div onFocusCapture={(e) => setFocus(`the Types tab, ${focusOf(e.target) ?? ""}`)}>
                <TypesDesigner
                  app={app}
                  issues={onTab("types")}
                  onLine={showLine}
                  onEdit={edit}
                  editable={editable}
                  saved={saved}
                  marked={marks?.marked}
                />
              </div>
            )}
            {tab === "stages" && <StagesDesigner app={app} issues={onTab("stages")} onLine={showLine} onEdit={edit} editable={editable} saved={saved} />}
            {tab === "pages" && (
              <PagesDesigner
                source={source}
                appId={appId}
                app={app}
                definition={checkAppSource(source).definition}
                issues={onTab("pages")}
                onLine={showLine}
                onEdit={edit}
                editable={editable}
              />
            )}
            {tab === "yaml" && <YamlTab source={source} onChange={setSource} issues={onTab("yaml")} line={line} onLine={setLine} />}
          </div>
        </div>
        <div className={`${wide ? "col-12" : "col-xl-4"} d-flex flex-column gap-3`}>
          <CheckCard check={check} isNew={!appId} />
          {/* M72-T10: what its buttons start, picked by id; Save all of a draft keeps them as held (it takes no picks). */}
          {!draftId && (
            <ButtonsCard
              runs={buttonRunsOf(source)}
              picks={{
                pipelines: (pipelines.data ?? []).filter((p) => p.currentVersion !== null).map((p) => pipelineChoice(p, appId ?? null)),
                bound: { ...check.result?.buttons, ...picked.pipelines },
                onPick: (name, id) => setPicked((p) => ({ ...p, pipelines: { ...p.pipelines, [name]: id } })),
              }}
              onName={(from, to) => edit((s) => setButtonRuns(s, from, to))}
              editable={editable}
            />
          )}
          {asking && (
            <AskModal
              usedBy={asking.usedBy}
              onClose={() => setAsking(null)}
              onSave={() => void save({ ...asking.answers, breakUses: true })}
            />
          )}
          <EditorChat
            appId={appId}
            editor={() => ({ source, ...(focus ? { focus } : {}) })}
            onUse={({ kind, source: proposed }) => {
              if (kind !== "app") {
                toast.info("That is a pipeline: open it from the chat on the Pipelines page.");
                return;
              }
              const changed = appMarks(source, proposed);
              edit(() => proposed);
              setMarks(changed);
              setTab("types");
            }}
            placeholder='What to change, e.g. "Add a due date to Bill", or about the field you are on: "Should this be money?"'
          />
          {/* Kept while on the other tabs: a pasted sample or a dry run is still there on return. */}
          <div className={tab === "types" ? undefined : "d-none"}>
            <DraftTypeCard types={app.types.map(([name]) => name)} onEdit={edit} />
          </div>
        </div>
      </div>
    </>
  );
}

/** The draft checked a moment after typing stops; the last answer kept while the next one comes. */
function useCheck(source: string | null, appId: string | undefined, pipelines?: Record<string, string | null>) {
  const [result, setResult] = useState<{ source: string; view: AppCheckView } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const latest = useRef(0);
  useEffect(() => {
    if (source === null) return;
    const ticket = ++latest.current;
    const timer = setTimeout(() => {
      api.apps
        .check(source, appId, pipelines)
        .then((view) => {
          if (ticket !== latest.current) return;
          setResult({ source, view });
          setError(null);
        })
        .catch((e: unknown) => ticket === latest.current && setError(e));
    }, 400);
    return () => clearTimeout(timer);
    // The picks by what they are, not by the object made each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, appId, JSON.stringify(pipelines ?? null)]);
  return { result: result?.view ?? null, checking: result?.source !== source && !error, error };
}

/** A new App: from nothing, or from one of the ready-made ones. */
function StartFrom({ onStart }: { onStart: (source: string) => void }) {
  return (
    <>
      <PageHeader pretitle={<Link to="/apps">Apps</Link>} title="New App" />
      <div className="card mb-3" data-testid="start-intro">
        <div className="card-body">
          <p className="mb-2">
            An App is what you keep about something (jobs, bills, products) and how you see it. You build it in three parts, each on its own
            tab:
          </p>
          <ol className="mb-2">
            <li>
              <strong>Types</strong>: what one of them is: its fields (a title, an amount, a date…).
            </li>
            <li>
              <strong>Stages</strong> (if it has any): where each one is (new, applied, paid) and how it moves on.
            </li>
            <li>
              <strong>Pages</strong>: its list in the menu and a page for each one.
            </li>
          </ol>
          <p className="mb-0 text-secondary">
            Then pipelines fill it: a pipeline names the App with <code>app:</code> and saves its entities. Start from nothing, or from one
            of these and change it.
          </p>
        </div>
      </div>
      <div className="row row-cards" data-testid="start-from">
        <div className="col-md-6 col-xl-4">
          <button
            type="button"
            className="card card-link text-start w-100 h-100"
            onClick={() => onStart(EMPTY_APP)}
            data-testid="start-empty"
          >
            <div className="card-body">
              <h3 className="card-title mb-1">
                <IconFile size={18} className="me-1" />
                Empty
              </h3>
              <div className="text-secondary">One type with a name, to grow from</div>
            </div>
          </button>
        </div>
        {APP_TEMPLATES.map((t) => (
          <div key={t.name} className="col-md-6 col-xl-4">
            <button
              type="button"
              className="card card-link text-start w-100 h-100"
              onClick={() => onStart(t.source)}
              data-testid="start-template"
            >
              <div className="card-body">
                <h3 className="card-title mb-1">{t.name}</h3>
                <div className="text-secondary">{t.description}</div>
              </div>
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

function CheckCard({ check, isNew }: { check: ReturnType<typeof useCheck>; isNew: boolean }) {
  const view = check.result;
  const problems = (view?.errors.length ?? 0) + (view?.pipelines.length ?? 0) + (view?.data.length ?? 0);
  return (
    <div className="card" data-testid="app-check">
      <div className="card-header">
        <h3 className="card-title d-flex align-items-center gap-2">
          {check.checking || !view ? (
            <IconLoader2 size={18} className="text-secondary" />
          ) : problems > 0 ? (
            <IconAlertTriangle size={18} className="text-red" />
          ) : (
            <IconCircleCheck size={18} className="text-green" />
          )}
          {check.checking || !view ? "Checking…" : problems > 0 ? `${problems} problem${problems === 1 ? "" : "s"}` : "No problems"}
        </h3>
      </div>
      <div className={`card-body d-flex flex-column gap-3 ${!check.error && !(view && (problems > 0 || !isNew)) ? "d-none" : ""}`}>
        <ErrorAlert error={check.error} />
        {view && view.errors.length > 0 && <div className="text-secondary small">Each is on its tab, and on the YAML tab at its line.</div>}
        {view && view.pipelines.length > 0 && (
          <div data-testid="broken-pipelines">
            <div className="fw-bold mb-1">It would break</div>
            {view.pipelines.map((p) => (
              <div key={p.pipelineId} className="mb-2">
                <Link to={`/pipelines/${p.pipelineId}`}>{p.name}</Link>
                <ul className="small mb-0 ps-3">
                  {p.errors.map((e, i) => (
                    <li key={i}>
                      {e.path && <code className="me-1">{e.path}</code>}
                      {e.message}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
        {view && view.usedBy.length > 0 && (
          <div data-testid="used-by">
            <div className="fw-bold mb-1">Other Apps read it</div>
            <UsedByList usedBy={view.usedBy} />
          </div>
        )}
        {view && <DataIssues issues={view.data} testId="app-data-issues" />}
        {view && view.asked.length > 0 && (
          <div data-testid="app-asked">
            <div className="fw-bold mb-1">Save will ask</div>
            <ul className="small mb-0 ps-3">
              {view.asked.map((a) => (
                <li key={a}>{a}</li>
              ))}
            </ul>
          </div>
        )}
        {!isNew && view && view.errors.length === 0 && (
          <div data-testid="app-changes">
            <div className="fw-bold mb-1">What changes</div>
            {view.changes.length === 0 ? (
              <div className="text-secondary small">Nothing yet</div>
            ) : (
              <ul className="small mb-0 ps-3">
                {view.changes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function YamlTab({
  source,
  onChange,
  issues,
  line,
  onLine,
}: {
  source: string;
  onChange: (source: string) => void;
  issues: AppIssue[];
  line: number | null;
  onLine: (line: number | null) => void;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const sorted = useMemo(() => [...issues].sort((a, b) => (a.line ?? 0) - (b.line ?? 0)), [issues]);
  useEffect(() => {
    const element = area.current;
    if (!element || line === null) return;
    const lines = source.split("\n");
    const start = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
    element.focus();
    element.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0));
    element.scrollTop = Math.max(0, (line - 5) * 20);
    onLine(null);
  }, [line, source, onLine]);
  return (
    <>
      {sorted.length > 0 && (
        <div className="card-body border-bottom">
          <Issues issues={sorted} onLine={onLine} testId="yaml-issues" />
        </div>
      )}
      <textarea
        ref={area}
        className="form-control border-0 font-monospace source-editor"
        rows={28}
        spellCheck={false}
        value={source}
        onChange={(e) => onChange(e.target.value)}
        aria-label="App definition"
        data-testid="app-source"
      />
    </>
  );
}

/** The YAML's top level, read loosely (nothing when it doesn't parse). */
function rootOf(source: string): unknown {
  try {
    return parseDocument(source).toJS() as unknown;
  } catch {
    return null;
  }
}

/** What the designer's Save asks first. */
function AskModal({ usedBy, onClose, onSave }: Readonly<{ usedBy: AppUsedByView[]; onClose: () => void; onSave: () => void }>) {
  return (
    <Modal
      title="Other Apps read what this changes"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Keep editing
          </button>
          <button type="button" className="btn btn-warning" onClick={onSave} data-testid="save-anyway">
            Save anyway
          </button>
        </>
      }
    >
      <p>After this save, each of these will need its data chosen again (or its App changed):</p>
      <UsedByList usedBy={usedBy} />
    </Modal>
  );
}

/** The pipelines its buttons' `run` names, as written (the YAML read as it is). */
function buttonRunsOf(source: string): string[] {
  const definition: AppDefinition | null = checkAppSource(source).definition;
  return [...new Set((definition?.pages ?? []).flatMap((p) => ("actions" in p ? p.actions.map((a) => a.run) : [])))];
}

/**
 * M72-T10 (references by id): what each of its buttons starts, picked from the user's pipelines: shown as it is bound,
 * by id, or bound to none; a pick writes the pipeline's name in each button that names it, and binds it by id.
 */
function ButtonsCard({
  runs,
  picks,
  onName,
  editable,
}: Readonly<{ runs: string[]; picks: PipelinePicks; onName: (from: string, to: string) => void; editable: boolean }>) {
  if (runs.length === 0) return null;
  return (
    <div className="card" data-testid="app-buttons">
      <div className="card-header">
        <h3 className="card-title">What its buttons start</h3>
      </div>
      <div className="card-body d-flex flex-column gap-2">
        {runs.map((run) => (
          <div key={run} className="d-flex align-items-center gap-2 small" data-testid="app-button-run" data-run={run}>
            <span className="text-secondary">Buttons running &quot;{run}&quot;:</span>
            <PipelinePick name={run} picks={picks} onName={(to) => onName(run, to)} disabled={!editable} label={`The pipeline "${run}" names`} testId="button-pipeline" />
          </div>
        ))}
      </div>
    </div>
  );
}
