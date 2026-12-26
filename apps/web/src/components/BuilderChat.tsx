import {
  type BuilderChatView,
  type BuilderMessageView,
  type BuilderPlanView,
  type BuilderStepView,
  type BuilderTurnView,
  type PipelineSuggestionView,
} from "@realentity/storm-shared";
import { stepsSummary, stepWords } from "../lib/builder-steps";
import { turnLines } from "../lib/builder-turn";
import { AnswerText } from "./AnswerText";
import { NeedsCard } from "./NeedsCard";
import { IconBulb, IconDeviceFloppy, IconEye, IconPencil, IconSend } from "@tabler/icons-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import { errorMessage } from "../lib/api";
import { useCatalog } from "../lib/catalog";
import { api } from "../lib/endpoints";
import { formatUsd } from "../lib/format";
import { useAction, useLoad } from "../lib/use-load";
import { CompileErrors, DiffList, PlanView, StepGraphView } from "./PlanView";
import { ProposalCheck } from "./ProposalCheck";
import { ProposedMappings } from "./ProposedMappings";
import { ErrorAlert, Loading } from "./ui";
import { AppProposal } from "./AppProposal";
import { PlanBeside, PlanCard } from "./PlanCard";

interface BuilderChatProps {
  /** null: no chat yet; one is created with the first message. */
  chatId: string | null;
  /** The pipeline the chat is about (docs/design.md §2.5); none for a new pipeline (docs/design.md §2.1). */
  pipelineId?: string;
  /** M34: the App the chat is about. */
  appId?: string;
  /** M38-T5: in an editor: what it has open and what the user is on, sent with each message. */
  editor?: () => { source: string; focus?: string };
  /** M38-T5: in an editor: a proposal goes into it (instead of opening the editor page). */
  onUse?: (proposal: { kind: "pipeline" | "app"; source: string }) => void;
  onCreated: (chatId: string) => void;
  /** A proposal was saved as a version. */
  onSaved?: (chat: BuilderChatView) => void;
  placeholder?: string;
  /** M72-T3: the page shows the chat's plan beside it; without this, the chat shows it above its messages. */
  onPlan?: (plan: BuilderPlanView | null) => void;
  /** M72-T9: a new chat is a question about the pipeline's runs: it only reads. */
  readOnly?: boolean;
  /** M72-T9: what the message box starts with (a question about one run), focused. */
  initialText?: string;
}

/**
 * The builder chat: the user describes or asks; the builder answers, asks back, or proposes a definition that
 * compiled. A proposal is saved (next version), dry-run or opened in the editor only when the user presses its button.
 */
export function BuilderChat({
  chatId,
  pipelineId,
  appId,
  editor,
  onUse,
  onCreated,
  onSaved,
  placeholder,
  onPlan,
  readOnly,
  initialText,
}: BuilderChatProps) {
  const chat = useLoad(
    () => (chatId ? api.builder.get(chatId) : Promise.resolve(null)),
    [chatId],
    (signal) => signal.type === "builder" && signal.chatId === chatId,
  );
  // M73-T5: a pipeline with no chat yet has its open suggestions shown all the same (Rules sends you here for them);
  // turning one into a change starts the chat.
  const unchatted = useLoad(
    () =>
      !chatId && pipelineId && !readOnly
        ? api.learning.get().then((learning) => learning.suggestions.filter((s) => s.pipelineId === pipelineId))
        : Promise.resolve([]),
    [chatId, pipelineId, readOnly],
  );
  const [text, setText] = useState(initialText ?? "");
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!initialText || !input.current) return;
    input.current.focus();
    input.current.setSelectionRange(initialText.length, initialText.length);
  }, [initialText]);
  const [sending, setSending] = useState<string | null>(null);
  const action = useAction();

  const send = async (message: string, suggestionId?: string) => {
    if (!message.trim()) return;
    setSending(message);
    const answered = await action.run(async () => {
      const id = chatId ?? (await api.builder.create(pipelineId, appId, readOnly)).chatId;
      if (!chatId) onCreated(id);
      return api.builder.send(id, message.trim(), suggestionId, editor?.());
    });
    setSending(null);
    if (!answered) return;
    setText("");
    chat.reload();
  };

  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void send(text);
  };

  const view = chat.data ?? null;
  const suggestions = view ? view.suggestions : (unchatted.data ?? []);
  const plan = view?.plan ?? null;
  useEffect(() => onPlan?.(plan), [onPlan, plan]);
  if (chatId && !view) return chat.error ? <ErrorAlert error={chat.error} /> : <Loading />;
  const busy = sending !== null;

  return (
    <div className="d-flex flex-column gap-3" data-testid="builder-chat">
      {view && !view.available && (
        <div className="alert alert-warning mb-0">The builder needs a model: set up Claude or a model server in Settings → AI. Until then, edit the YAML directly.</div>
      )}
      {suggestions.length > 0 && (
        <Suggestions
          suggestions={suggestions}
          busy={busy}
          onApply={(s) => void send("Apply this suggestion from the reflection.", s.suggestionId)}
        />
      )}
      {(view?.readOnly ?? readOnly) && (
        <div className="alert alert-info mb-0" data-testid="builder-read-only">
          A question about its runs: this chat only reads, it changes nothing. To change the pipeline, start a new chat.
        </div>
      )}
      {plan && !onPlan && <PlanBeside plan={plan} />}
      {view?.messages.map((message) => (
        <Message key={message.messageId} chat={view} message={message} onSaved={onSaved} onChanged={chat.reload} onUse={onUse} />
      ))}
      {sending && <UserBubble text={sending} />}
      {/* M72-T9: how far it is, also in another tab with this chat open. */}
      {view?.turn ? (
        <TurnProgress turn={view.turn} messageCapUsd={view.messageCapUsd} />
      ) : (
        sending && <Loading label="The builder is thinking (this can take a minute)…" />
      )}
      <ErrorAlert error={action.error} />
      <div>
        <textarea
          ref={input}
          className="form-control"
          rows={3}
          value={text}
          disabled={busy || view?.available === false}
          placeholder={placeholder ?? "Describe what the pipeline should do, or what to change"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
          aria-label="Message to the builder"
          data-testid="builder-input"
        />
        <div className="d-flex align-items-center gap-2 mt-2">
          {view && (
            <span className="small text-secondary">
              {view.model} ·{" "}
              {view.costCapUsd === null
                ? `${Math.round((view.tokensUsed / view.tokenCap) * 100)}% of this chat's tokens`
                : `${formatUsd(view.costUsd)} of this chat's ${formatUsd(view.costCapUsd)}`}
            </span>
          )}
          <button
            type="button"
            className="btn btn-primary ms-auto"
            disabled={busy || !text.trim() || view?.available === false}
            onClick={() => void send(text)}
            data-testid="builder-send"
          >
            <IconSend size={18} className="me-1" />
            Send
          </button>
        </div>
      </div>
    </div>
  );
}

function TurnProgress({ turn, messageCapUsd }: Readonly<{ turn: BuilderTurnView; messageCapUsd: number | null }>) {
  const { doing, spent, built } = turnLines(turn, messageCapUsd);
  return (
    <div className="d-flex align-items-start gap-2 text-secondary py-2" data-testid="builder-progress">
      <span className="spinner-border spinner-border-sm mt-1" role="status" />
      <div>
        <div data-testid="builder-progress-doing">{doing}…</div>
        <div className="small" data-testid="builder-progress-spent">
          {spent}
        </div>
        {built && (
          <div className="small" data-testid="builder-progress-built">
            {built}
          </div>
        )}
      </div>
    </div>
  );
}

/** M72-T9: the tools an answer used, folded under it: what each did, what it named, and which failed. */
function Steps({ steps }: Readonly<{ steps: BuilderStepView[] }>) {
  return (
    <details className="small text-secondary" data-testid="builder-steps">
      <summary>{stepsSummary(steps)}</summary>
      <ol className="mb-0 mt-1 ps-3">
        {steps.map((step, i) => (
          // The same step can come twice: their order is all there is.
          <li key={`${i}:${step.tool}`} data-testid="builder-step">
            {stepWords(step.tool)}
            {step.about && <span className="text-body">: {step.about}</span>}
            {step.failed && <span className="badge bg-red-lt ms-2">failed</span>}
          </li>
        ))}
      </ol>
    </details>
  );
}

function UserBubble({ text }: { text: string }) {
  return (
    <div className="d-flex justify-content-end">
      <div className="card bg-primary-lt mb-0" style={{ maxWidth: "85%" }}>
        <div className="card-body py-2 text-pre-line">{text}</div>
      </div>
    </div>
  );
}

function Message({
  chat,
  message,
  onSaved,
  onChanged,
  onUse,
}: {
  chat: BuilderChatView;
  message: BuilderMessageView;
  onSaved?: (chat: BuilderChatView) => void;
  onChanged: () => void;
  onUse?: BuilderChatProps["onUse"];
}) {
  if (message.role === "user") return <UserBubble text={message.text} />;
  return (
    <div className="d-flex flex-column gap-2" data-testid="builder-answer">
      {message.plan && <PlanCard plan={message.plan.plan} version={message.plan.version} asks={message.plan.version === 1 && !message.proposal && !message.appProposal} />}
      {message.text && <AnswerText text={message.text} />}
      {message.steps.length > 0 && <Steps steps={message.steps} />}
      {message.error && <div className="alert alert-danger mb-0">{message.error}</div>}
      {message.compileErrors && <CompileErrors errors={message.compileErrors} title="The builder's last proposal doesn't compile" />}
      {message.proposal && <Proposal chat={chat} message={message} onSaved={onSaved} onChanged={onChanged} onUse={onUse} />}
      {message.appProposal && (
        <AppProposal chat={chat} message={message} onChanged={onChanged} onUse={onUse && ((source) => onUse({ kind: "app", source }))} />
      )}
    </div>
  );
}

function Proposal({
  chat,
  message,
  onSaved,
  onChanged,
  onUse,
}: {
  chat: BuilderChatView;
  message: BuilderMessageView;
  onSaved?: (chat: BuilderChatView) => void;
  onChanged: () => void;
  onUse?: BuilderChatProps["onUse"];
}) {
  const proposal = message.proposal!;
  const catalog = useCatalog();
  const navigate = useNavigate();
  const action = useAction();
  const [showPlan, setShowPlan] = useState(chat.currentVersion === null && proposal.status === "open");
  const next = (chat.currentVersion ?? 0) + 1;
  const open = proposal.status === "open";

  const save = async () => {
    const saved = await action.run(
      () => api.builder.save(chat.chatId, message.messageId),
      (e) => toast.error(errorMessage(e)),
    );
    if (!saved) return;
    toast.success(`Saved as v${saved.currentVersion}`);
    onChanged();
    onSaved?.(saved);
  };
  const dryRun = async () => {
    const response = await action.run(
      () => api.builder.dryRun(chat.chatId, message.messageId),
      (e) => toast.error(errorMessage(e)),
    );
    if (response) void navigate(`/runs/${response.run.runId}`);
  };
  const edit = () =>
    void navigate(chat.pipelineId ? `/pipelines/${chat.pipelineId}/edit` : "/pipelines/new", { state: { source: proposal.source } });

  return (
    <div className={`card mb-0 ${open ? "border-primary" : ""}`} data-testid="builder-proposal">
      <div className="card-header">
        <h3 className="card-title">
          Proposal
          {proposal.status === "saved" && <span className="badge bg-green-lt ms-2">saved as v{proposal.savedVersion}</span>}
          {proposal.status === "superseded" && <span className="badge bg-secondary-lt ms-2">replaced by a later proposal</span>}
        </h3>
        <div className="card-actions">
          <button type="button" className="btn btn-sm btn-ghost-secondary" onClick={() => setShowPlan((s) => !s)}>
            {showPlan ? "Hide the plan" : "Show the plan"}
          </button>
        </div>
      </div>
      <div className="card-body d-flex flex-column gap-3">
        <div className="fw-bold">{proposal.summary}</div>
        {/* M77-T3b: a new pipeline that names no App is saved in a small App of its own. */}
        {open && !chat.pipelineId && !proposal.definition.app && (
          <div className="small text-secondary" data-testid="builder-new-app">
            Saved in a new App of its own, named after it.
          </div>
        )}
        {proposal.diff && chat.currentVersion !== null && <DiffList changes={proposal.diff.changes} against={chat.currentVersion} />}
        {proposal.warnings.length > 0 && (
          <ul className="small text-secondary mb-0">
            {proposal.warnings.map((w) => (
              <li key={`${w.path}:${w.message}`}>{w.message}</li>
            ))}
          </ul>
        )}
        {open && proposal.check && <ProposalCheck check={proposal.check} />}
        <ProposedMappings
          mappings={proposal.mappings ?? []}
          editor={proposal.status === "saved" && chat.pipelineId ? `/pipelines/${chat.pipelineId}/edit` : null}
        />
        {showPlan && (
          <>
            <StepGraphView definition={proposal.definition} catalog={catalog} />
            <PlanView definition={proposal.definition} policy={proposal.policy} catalog={catalog} />
          </>
        )}
      </div>
      {open && (
        <div className="card-footer d-flex gap-2 flex-wrap">
          {onUse ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={action.busy}
              onClick={() => onUse({ kind: "pipeline", source: proposal.source })}
              data-testid="builder-use"
            >
              <IconPencil size={18} className="me-1" />
              Use in the editor
            </button>
          ) : (
            <button type="button" className="btn" disabled={action.busy} onClick={edit}>
              <IconPencil size={18} className="me-1" />
              Open in the editor
            </button>
          )}
          <button type="button" className="btn" disabled={action.busy} onClick={() => void dryRun()}>
            <IconEye size={18} className="me-1" />
            Dry run
          </button>
          <button
            type="button"
            className={`btn ms-auto ${onUse ? "" : "btn-primary"}`}
            disabled={action.busy}
            onClick={() => void save()}
            data-testid="builder-save"
          >
            <IconDeviceFloppy size={18} className="me-1" />
            Save as v{next}
          </button>
        </div>
      )}
      {proposal.status === "saved" && chat.pipelineId && (
        <div className="card-footer d-flex flex-column gap-2">
          {/* M50-T5: what it needs, chosen here; the builder never names a credential. */}
          <NeedsCard load={() => api.pipelines.bindings(chat.pipelineId!)} save={(body) => api.pipelines.setBindings(chat.pipelineId!, body)} />
          <Link to={`/pipelines/${chat.pipelineId}`}>Open the pipeline</Link>
        </div>
      )}
    </div>
  );
}

function Suggestions({
  suggestions,
  busy,
  onApply,
}: {
  suggestions: PipelineSuggestionView[];
  busy: boolean;
  onApply: (suggestion: PipelineSuggestionView) => void;
}) {
  return (
    <div className="card mb-0 border-yellow" data-testid="builder-suggestions">
      <div className="card-header">
        <h3 className="card-title">
          <IconBulb size={18} className="me-1" />
          Suggested by reflection
        </h3>
      </div>
      <div className="list-group list-group-flush">
        {suggestions.map((s) => (
          <div key={s.suggestionId} className="list-group-item d-flex gap-2 align-items-start">
            <div className="flex-fill">
              <div>{s.text}</div>
              {s.rationale && <div className="small text-secondary">{s.rationale}</div>}
            </div>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onApply(s)}>
              Turn into a change
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
