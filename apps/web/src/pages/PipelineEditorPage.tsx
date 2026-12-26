import {
  setPipelineProperty,
  setStepInput,
  type CompilePipelineResponse,
  type DryRunPipelineResponse,
  type PipelineDetailView,
  type ReferenceBindings,
  type ReferenceConflictView,
  type RunDetailView,
} from "@realentity/storm-shared";
import { IconArrowBackUp, IconChecks, IconDeviceFloppy, IconEye, IconTrash, IconUpload } from "@tabler/icons-react";
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { parseDocument } from "yaml";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "react-toastify";
import { CompileErrors, DiffList, PlanView, StepGraphView } from "../components/PlanView";
import { pipelineChoice } from "../lib/pipeline-choice";
import { StepCards } from "../components/StepCards";
import { TryHere } from "../components/TryHere";
import { MapOnto } from "../components/MapToMapper";
import { triedItems } from "../lib/map-to";
import { BuilderMarksBanner, EditorChat } from "../components/EditorChat";
import { ReferenceQuestions } from "../components/ReferenceQuestions";
import { focusOf } from "../lib/focus";
import { pipelineMarks, type BuilderMarks } from "../lib/builder-marks";
import { DataPicker } from "../components/DataPicker";
import { offersFor, outputsOf } from "../lib/data-picker";
import { loosePipeline, useTriggerTypes } from "../lib/step-cards";
import { type DesignerEdit } from "../components/TypesDesigner";
import { ErrorAlert, Loading, PageHeader, StatusBadge } from "../components/ui";
import { useCatalog } from "../lib/catalog";
import { api } from "../lib/endpoints";
import { bindingsFor, NOTHING_PICKED, referenceConflictOf, withAnswers, type Picked } from "../lib/reference-conflict";
import { definitionToSource, NEW_PIPELINE_TEMPLATE } from "../lib/source";
import { useAction, useLoad } from "../lib/use-load";

const MAX_UPLOAD_BYTES = 200_000;

/**
 * Authoring and review (docs/design.md §2.1): paste or upload YAML → check (errors, or the readable plan, step graph, policy
 * and diff against the current version) → dry run → save as the next version. A dry run stores the source as the
 * pipeline's draft; saving the same source keeps that dry run with the new version.
 */
export function PipelineEditorPage() {
  const params = useParams();
  const navigate = useNavigate();
  // M75-T5: ?map=<step>: that step's mapper opened (a saved proposal's "Open its mapper").
  const mapAt = useSearchParams()[0].get("map");
  const catalog = useCatalog();
  const [pipelineId, setPipelineId] = useState<string | undefined>(params.pipelineId);
  const existing = useLoad(() => (params.pipelineId ? api.pipelines.get(params.pipelineId) : Promise.resolve(null)), [params.pipelineId]);
  // A builder proposal opened here from the chat ("Open in the editor").
  const handed = (useLocation().state as { source?: string } | null)?.source;
  const [source, setSource] = useState<string | null>(handed ?? (params.pipelineId ? null : NEW_PIPELINE_TEMPLATE));
  const [checked, setChecked] = useState<{ source: string; response: CompilePipelineResponse } | null>(null);
  const [dryRunId, setDryRunId] = useState<string | null>(null);
  const [pipeline, setPipeline] = useState<PipelineDetailView | null>(null);
  const action = useAction();
  const fileInput = useRef<HTMLInputElement>(null);
  // M36: the cards (each change an edit of the YAML, with Undo) or the YAML itself.
  const [tab, setTab] = useState<"cards" | "yaml">("cards");
  const [undo, setUndo] = useState<string[]>([]);
  const apps = useLoad(() => api.apps.list(), []);
  const pipelines = useLoad(() => api.pipelines.list(), []);
  // M50-T4: the credentials chosen on the cards, by the slot each made.
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const credentials = useLoad(() => api.credentials.list().catch(() => []), []);
  const appName = (() => {
    try {
      const parsed = parseDocument(source ?? "").toJS() as { app?: unknown } | null;
      return typeof parsed?.app === "string" ? parsed.app : "";
    } catch {
      return "";
    }
  })();
  const triggerData = useLoad(() => api.steps.triggers(), []);
  // M37-T3: the last "try up to here": its run, kept while editing, so the cards after it pick from what it gave.
  const [tried, setTried] = useState<{ runId: string; stopAfter: string } | null>(null);
  // M75-T2: each mapper's pasted sample, by its step: in the browser only, never saved.
  const [samples, setSamples] = useState<Record<string, string>>({});
  // M38-T5: what the user is on (sent to the builder), and what its proposal changed once used here.
  const [focus, setFocus] = useState<string | undefined>(undefined);
  const [marks, setMarks] = useState<BuilderMarks | null>(null);
  // M72-T10: what a save or a dry run asked first (its App, the pipelines it names), for this text; and what was picked,
  // in its selectors or on the cards, by id: it goes with each save, dry run and check while the text names the same.
  const [asked, setAsked] = useState<{ source: string; conflict: ReferenceConflictView; action: string; redo: (bindings?: ReferenceBindings) => void } | null>(null);
  const [picked, setPicked] = useState<Picked>(NOTHING_PICKED);
  // What the text's references are bound to, by id: as the last check bound them, with what was picked since.
  const refs = checked?.response.result.ok ? checked.response.result.definition.refs : undefined;
  // M77-T3c1: until the text is first checked, the App the pipeline is in, so a pick names a pipeline of its App bare.
  const held = checked ? (refs?.appId ?? null) : (existing.data?.app.appId ?? null);
  const appId = picked.app && picked.app.text === (appName || null) ? picked.app.id : held;
  const app = useLoad(() => (appId ? api.apps.get(appId) : Promise.resolve(null)), [appId]);
  const types = useTriggerTypes(app.data?.definition ?? null);
  const triedRun = useLoad(
    () => (tried ? api.runs.get(tried.runId) : Promise.resolve(null)),
    [tried?.runId],
    (signal) => tried !== null && (signal.type === "run" || signal.type === "step") && signal.runId === tried.runId,
  );

  // Checked a moment after each change, so the cards show their problems as the user goes.
  const latestCheck = useRef(0);
  useEffect(() => {
    if (source === null || !source.trim()) return;
    const ticket = ++latestCheck.current;
    const timer = setTimeout(() => {
      api.pipelines
        .compile(source, pipelineId, bindingsFor(picked, appName || null))
        .then((response) => ticket === latestCheck.current && setChecked({ source, response }))
        .catch(() => undefined);
    }, 500);
    return () => clearTimeout(timer);
  }, [source, pipelineId, picked, appName]);

  // Editing: start from the draft if there is one, else the current version.
  useEffect(() => {
    const loaded = existing.data;
    if (loaded) setPipeline((shown) => shown ?? loaded);
  }, [existing.data]);
  useEffect(() => {
    if (!existing.data || source !== null) return;
    const from = existing.data.draft ?? existing.data.current;
    setSource(from ? definitionToSource(from.definition) : NEW_PIPELINE_TEMPLATE);
  }, [existing.data, source]);

  if (params.pipelineId && (source === null || !pipeline)) return existing.error ? <ErrorAlert error={existing.error} /> : <Loading />;
  const text = source ?? "";
  const upToDate = checked?.source === text;
  const result = upToDate ? checked.response.result : null;
  const nextVersion = (pipeline?.currentVersion ?? 0) + 1;

  const editable = parseDocument(text).errors.length === 0;
  const edit = (change: DesignerEdit) => {
    try {
      const next = change(text);
      if (next === text) return;
      setUndo((u) => [...u.slice(-49), text]);
      setSource(next);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };
  // The last check's problems, while the next one comes.
  const shownIssues = checked && !checked.response.result.ok ? checked.response.result.errors : [];

  /** M72-T10: what was chosen for this text, sent with each try of it. */
  const bindings = bindingsFor(picked, appName || null);
  /** M72-T10: a save or a dry run that asks first shows its selectors; the answers go on with the same try. */
  const asking = (what: string, redo: (bindings?: ReferenceBindings) => void) => (error: unknown) => {
    const conflict = referenceConflictOf(error);
    setAsked(conflict && { source: text, conflict, action: what, redo });
  };
  const answer = (answers: Record<string, string | null>) => {
    if (!asked) return;
    const next = withAnswers(picked, asked.conflict.questions, answers);
    setPicked(next);
    setAsked(null);
    asked.redo(bindingsFor(next, appName || null));
  };

  const check = async () => {
    const response = await action.run(() => api.pipelines.compile(text, pipelineId, bindings));
    if (response) setChecked({ source: text, response });
  };

  /** M77-T3a: a new pipeline that names no App: its first dry run makes a new App of its own, then the text names it. */
  const newApp = !pipelineId && !appName;
  const inItsApp = (response: DryRunPipelineResponse) => {
    const draft = response.pipeline.draft?.definition;
    if (!newApp || !draft?.app || !draft.refs?.appId) return;
    const made = { text: draft.app, id: draft.refs.appId };
    edit((s) => setPipelineProperty(s, "app", made.text));
    setPicked((p) => ({ ...p, app: made }));
  };

  const dryRun = async (chosen = bindings) => {
    setAsked(null);
    const response = await action.run(
      () => api.pipelines.dryRun(text, pipelineId, undefined, chosen, newApp),
      asking("Dry run", (b) => void dryRun(b)),
    );
    if (!response) return;
    inItsApp(response);
    setPipelineId(response.pipeline.pipelineId);
    setPipeline(response.pipeline);
    setDryRunId(response.run.runId);
  };

  const tryUpTo = async (stopAfter: string, chosen = bindings) => {
    setAsked(null);
    const response = await action.run(
      () => api.pipelines.dryRun(text, pipelineId, stopAfter, chosen, newApp),
      asking("Try", (b) => void tryUpTo(stopAfter, b)),
    );
    if (!response) return;
    inItsApp(response);
    setPipelineId(response.pipeline.pipelineId);
    setPipeline(response.pipeline);
    setDryRunId(response.run.runId);
    setTried({ runId: response.run.runId, stopAfter });
  };

  const save = async (chosen = bindings) => {
    setAsked(null);
    const saved = await action.run(
      async () => {
        // M77-T3a: a new one that names no App goes into a new App of its own, made with it.
        const pipeline = pipelineId ? await api.pipelines.addVersion(pipelineId, text, chosen) : await api.pipelines.create(text, chosen, newApp);
        await fillChosen(pipeline.pipelineId);
        return pipeline;
      },
      asking("Save", (b) => void save(b)),
    );
    if (!saved) return;
    toast.success(`Saved as v${saved.currentVersion}`);
    void navigate(`/pipelines/${saved.pipelineId}`);
  };

  /** M50-T4: the credentials chosen on the cards fill the slots they made (the pipeline's own: its App's are the App's). */
  const fillChosen = async (id: string) => {
    if (Object.keys(chosen).length === 0) return;
    const own = new Set((await api.pipelines.bindings(id)).filter((b) => b.owner === "pipeline").map((b) => b.slot));
    const body = Object.fromEntries(Object.entries(chosen).filter(([slot]) => own.has(slot)).map(([slot, credentialId]) => [slot, { credentialId }]));
    if (Object.keys(body).length > 0) await api.pipelines.setBindings(id, body);
  };

  const discard = async () => {
    if (!pipelineId) return;
    const done = await action.run(async () => {
      await api.pipelines.discardDraft(pipelineId);
      return true;
    });
    if (!done) return;
    toast.info("Draft discarded");
    void navigate(pipeline?.currentVersion ? `/pipelines/${pipelineId}` : "/pipelines");
  };

  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > MAX_UPLOAD_BYTES) return toast.error("That file is too large for a pipeline definition");
    setSource(await file.text());
  };

  return (
    <>
      <PageHeader
        pretitle={pipeline ? <Link to={`/pipelines/${pipelineId}`}>{pipeline.name}</Link> : "New pipeline"}
        title={pipeline?.currentVersion ? `Edit: next is v${nextVersion}` : "Author a pipeline"}
        actions={
          pipeline?.hasDraft && (
            <button type="button" className="btn btn-outline-danger" disabled={action.busy} onClick={() => void discard()}>
              <IconTrash size={18} className="me-1" />
              Discard draft
            </button>
          )
        }
      />
      <div className="row g-3">
        <div className="col-xl-7">
          <div className="card">
            <div className="card-header">
              <ul className="nav nav-tabs card-header-tabs" role="tablist">
                {(
                  [
                    ["cards", "Cards"],
                    ["yaml", "YAML"],
                  ] as const
                ).map(([t, label]) => (
                  <li key={t} className="nav-item">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab === t}
                      className={`nav-link ${tab === t ? "active" : ""}`}
                      onClick={() => setTab(t)}
                      data-testid={`pipeline-tab-${t}`}
                    >
                      {label}
                      {t === "cards" && shownIssues.length > 0 && <span className="badge bg-red-lt ms-2">{shownIssues.length}</span>}
                    </button>
                  </li>
                ))}
              </ul>
              <div className="card-actions btn-list">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={undo.length === 0}
                  onClick={() => {
                    setSource(undo.at(-1)!);
                    setUndo((u) => u.slice(0, -1));
                    setMarks(null);
                  }}
                  data-testid="pipeline-undo"
                >
                  <IconArrowBackUp size={16} className="me-1" />
                  Undo
                </button>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".yaml,.yml,.json,text/yaml,application/json"
                  hidden
                  onChange={(e) => void upload(e)}
                />
                <button type="button" className="btn btn-sm" onClick={() => fileInput.current?.click()}>
                  <IconUpload size={16} className="me-1" />
                  Upload
                </button>
              </div>
            </div>
            <div className="card-body py-2 border-bottom small text-secondary" data-testid="tab-intro">
              {tab === "cards"
                ? "What starts the pipeline, then its steps in order: each does one thing with what the ones before it gave. "
                : "The pipeline as YAML: what the cards show, written out. "}
              The tabs and the YAML are the same pipeline: a change on one is on the other, and Undo takes back the tabs' changes.
            </div>
            {marks && tab === "cards" && (
              <div className="card-body pb-0">
                <BuilderMarksBanner marks={marks} onClear={() => setMarks(null)} />
              </div>
            )}
            {tab === "cards" ? (
              <div onFocusCapture={(e) => setFocus(focusOf(e.target))}>
                <StepCards
                  marked={marks?.marked}
                  source={text}
                  onEdit={edit}
                  editable={editable}
                  catalog={catalog}
                  issues={shownIssues}
                  apps={(apps.data ?? []).map((a) => ({ id: a.appId, name: a.name, acronym: a.acronym }))}
                  appId={appId}
                  isNew={!pipelineId}
                  onApp={(chosen) => {
                    // M74-T2c1: the text names it by its acronym.
                    edit((s) => setPipelineProperty(s, "app", chosen?.acronym ?? ""));
                    setPicked((p) => ({ ...p, app: { text: chosen?.acronym ?? null, id: chosen?.id ?? null } }));
                  }}
                  types={types}
                  pipelines={{
                    pipelines: (pipelines.data ?? [])
                      .filter((p) => p.currentVersion !== null && p.pipelineId !== pipelineId)
                      .map((p) => pipelineChoice(p, appId ?? null)),
                    bound: { ...refs?.pipelines, ...picked.pipelines },
                    onPick: (name, id) => setPicked((p) => ({ ...p, pipelines: { ...p.pipelines, [name]: id } })),
                  }}
                  credentials={credentials.data ?? []}
                  onCredential={(slot, credentialId) => setChosen((c) => ({ ...c, [slot]: credentialId }))}
                  picker={(stepIndex, input, kind, onPick) => {
                    const loose = loosePipeline(text);
                    if (!loose) return null;
                    const offers = offersFor(
                      {
                        pipeline: loose,
                        catalog,
                        triggers: triggerData.data ?? null,
                        app: app.data?.definition ?? null,
                        outputs: outputsOf(triedRun.data),
                      },
                      stepIndex,
                      input,
                    );
                    return <DataPicker offers={offers} insert={kind === "insert"} onPick={onPick} label={input} />;
                  }}
                  mapTo={(step, index) => (
                    <MapOnto
                      app={app.data?.definition ?? null}
                      with={step.with}
                      onFields={(fields) => edit((s) => setStepInput(s, index, "fields", fields))}
                      tried={triedItems(step.with.items, outputsOf(triedRun.data))}
                      sample={samples[step.id] ?? ""}
                      onSample={(text) => setSamples((all) => ({ ...all, [step.id]: text }))}
                      editable={editable}
                      opened={mapAt === step.id}
                    />
                  )}
                  tryHere={(step) => (
                    <TryHere
                      stepId={step.id}
                      run={tried && triedRun.data?.runId === tried.runId ? triedRun.data : null}
                      stopAfter={tried?.stopAfter ?? null}
                      onTry={() => void tryUpTo(step.id)}
                      busy={action.busy}
                    />
                  )}
                />
              </div>
            ) : (
              <textarea
                className="form-control border-0 font-monospace source-editor"
                rows={24}
                spellCheck={false}
                value={text}
                onChange={(e) => setSource(e.target.value)}
                aria-label="Pipeline definition"
                data-testid="pipeline-source"
              />
            )}
            <div className="card-footer d-flex gap-2 flex-wrap">
              <button type="button" className="btn" disabled={action.busy || !text.trim()} onClick={() => void check()} data-testid="check">
                <IconChecks size={18} className="me-1" />
                Check
              </button>
              <button
                type="button"
                className="btn"
                disabled={action.busy || !result?.ok}
                onClick={() => void dryRun()}
                data-testid="dry-run"
              >
                <IconEye size={18} className="me-1" />
                Dry run
              </button>
              <button
                type="button"
                className="btn btn-primary ms-auto"
                disabled={action.busy || !result?.ok}
                onClick={() => void save()}
                data-testid="save"
              >
                <IconDeviceFloppy size={18} className="me-1" />
                Save as v{nextVersion}
              </button>
            </div>
          </div>
        </div>

        <div className="col-xl-5 d-flex flex-column gap-3">
          <EditorChat
            pipelineId={pipeline?.currentVersion ? pipelineId : undefined}
            editor={() => ({ source: text, ...(focus ? { focus } : {}) })}
            onUse={({ source: proposed }) => {
              const changed = pipelineMarks(text, proposed);
              edit(() => proposed);
              setMarks(changed);
              setTab("cards");
            }}
            placeholder='What to change, e.g. "Also skip LinkedIn emails", or about the card you are on: "Why is this one empty?"'
          />
          {asked?.source === text ? (
            <ReferenceQuestions conflict={asked.conflict} busy={action.busy} action={asked.action} onAnswer={answer} onCancel={() => {
                setAsked(null);
                action.clearError();
              }}
            />
          ) : (
            <ErrorAlert error={action.error} />
          )}
          {!checked && <div className="text-secondary">Check the definition to see its plan, what it may do and what changed.</div>}
          {checked && !upToDate && <div className="alert alert-warning">The definition changed since the last check. Check it again.</div>}
          {dryRunId && <DryRunStatus runId={dryRunId} />}
          {result && !result.ok && <CompileErrors errors={result.errors} />}
          {result?.ok && (
            <>
              {result.warnings.length > 0 && (
                <div className="alert alert-info">
                  <ul className="mb-0">
                    {result.warnings.map((w) => (
                      <li key={`${w.path}:${w.message}`}>{w.message}</li>
                    ))}
                  </ul>
                </div>
              )}
              {checked?.response.diff && pipeline?.currentVersion && (
                <DiffList changes={checked.response.diff.changes} against={pipeline.currentVersion} />
              )}
              <div className="card">
                <div className="card-header">
                  <h3 className="card-title">Step graph</h3>
                </div>
                <div className="card-body">
                  <StepGraphView definition={result.definition} catalog={catalog} />
                </div>
              </div>
              <div className="card">
                <div className="card-body">
                  <PlanView definition={result.definition} policy={result.policy} catalog={catalog} />
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

/** The draft's dry run, live: what it would propose (previews) and how far it got. */
function DryRunStatus({ runId }: { runId: string }) {
  const run = useLoad<RunDetailView>(
    () => api.runs.get(runId),
    [runId],
    (signal) => (signal.type === "run" || signal.type === "step" || signal.type === "proposal") && signal.runId === runId,
  );
  if (!run.data) return <Loading label="Starting the dry run…" />;
  const previews = run.data.proposals.filter((p) => p.status === "PREVIEW");
  const failed = run.data.steps.filter((s) => s.status === "FAILED");
  return (
    <div className="card border-azure" data-testid="dry-run-status">
      <div className="card-body">
        <div className="d-flex align-items-center gap-2">
          <strong>Dry run</strong>
          <StatusBadge status={run.data.status} />
          <Link to={`/runs/${runId}`} className="ms-auto">
            Open the run
          </Link>
        </div>
        <div className="text-secondary small mt-1">
          No side effects: each would-be action is a preview, and its step is skipped.
          {run.data.steps.length > 0 && ` ${run.data.steps.filter((s) => s.status === "DONE").length} step(s) done.`}
        </div>
        {run.data.summary && (
          <div className="small mt-1" data-testid="dry-run-summary">
            {run.data.summary}
          </div>
        )}
        {previews.length > 0 && (
          <ul className="mt-2 mb-0">
            {previews.map((p) => (
              <li key={p.proposalId}>
                Would {p.kind === "act" ? "act" : "ask you"}: <strong>{p.stepKey}</strong>
                {p.itemIndex !== null && ` #${p.itemIndex + 1}`} → {p.target}
              </li>
            ))}
          </ul>
        )}
        {failed.map((s) => (
          <div key={s.stepId} className="text-danger small mt-1">
            {s.stepKey}: {s.error}
          </div>
        ))}
      </div>
    </div>
  );
}
