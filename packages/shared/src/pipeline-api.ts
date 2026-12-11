import { z } from "zod";
import { type CompiledDefinition, type CompiledPolicy, type CompileResult } from "./pipeline";
import { type LastRunView, type RunDetailView } from "./runs-api";

/**
 * M72-T10: what the source's references are, by id, as the user chose them in a selector (references by id, never by
 * name). `app`: the pipeline's App, null for none. `pipelines`: each pipeline it starts or follows (a trigger, a
 * flow.later, an App's button), by the name in the text; null: none, so it starts nothing. One left out is kept as the
 * source holds it.
 */
export const ReferenceBindingsSchema = z
  .object({
    app: z.uuid().nullable().optional(),
    pipelines: z.record(z.string().min(1).max(200), z.uuid().nullable()).optional(),
  })
  .strict();
export type ReferenceBindings = z.infer<typeof ReferenceBindingsSchema>;

/** Pipeline source as authored: YAML (JSON is valid YAML). */
export const PipelineSourceSchema = z.object({ source: z.string().min(1).max(200_000), bindings: ReferenceBindingsSchema.optional() });
export type PipelineSourceRequest = z.infer<typeof PipelineSourceSchema>;

/** M77-T3a: a new pipeline; `newApp`: in a new App of its own, made with it and titled as it (its text names none). */
export const CreatePipelineSchema = PipelineSourceSchema.extend({ newApp: z.boolean().optional() });
export type CreatePipelineRequest = z.infer<typeof CreatePipelineSchema>;

export const CompilePipelineSchema = PipelineSourceSchema.extend({
  /** When set, the response includes the diff against this pipeline's current version. */
  pipelineId: z.uuid().optional(),
});
export type CompilePipelineRequest = z.infer<typeof CompilePipelineSchema>;

/**
 * Dry run before saving (docs/design.md §2.1): the source becomes the pipeline's draft (a new pipeline without one), and a
 * dry run of the draft starts. Saving the same source later turns the draft into the next version.
 */
export const DryRunPipelineSchema = CompilePipelineSchema.extend({
  /** M37-T3: try up to this step: the run stops after it. */
  stopAfter: z.string().min(1).max(64).optional(),
  /** M77-T3a: a new pipeline's (no pipelineId): in a new App of its own, made with its draft. */
  newApp: z.boolean().optional(),
});
export type DryRunPipelineRequest = z.infer<typeof DryRunPipelineSchema>;

/** Something a reference can be bound to: what a selector lists, by its name now. */
export interface ReferenceChoiceView {
  id: string;
  name: string;
}

/**
 * M72-T10: a reference whose text names something other than what the pipeline holds: the save asks first, as a
 * selector with `match` chosen (null: nothing has that name), and is sent again with the answer in `bindings`.
 */
export interface ReferenceQuestionView {
  /** The pipeline's App, or a pipeline it names (answered under `bindings.pipelines[text]`). */
  reference: "app" | "pipeline";
  /** What the text names; null: nothing. */
  text: string | null;
  held: ReferenceChoiceView | null;
  match: ReferenceChoiceView | null;
}

/** The 409 of a save that asks first (M72-T10). */
export interface ReferenceConflictView {
  message: string;
  questions: ReferenceQuestionView[];
}

export interface DryRunPipelineResponse {
  pipeline: PipelineDetailView;
  run: RunDetailView;
}

/**
 * Enable (run on its schedule), mark essential (keeps running when the LLM budget is spent), and (M54) auto-approve:
 * act without asking at its gates when the user starts it, for the current version.
 */
export const UpdatePipelineSchema = z
  .object({ enabled: z.boolean().optional(), essential: z.boolean().optional(), autoApprove: z.boolean().optional() })
  .strict()
  .refine((body) => body.enabled !== undefined || body.essential !== undefined || body.autoApprove !== undefined, "nothing to update");
export type UpdatePipelineRequest = z.infer<typeof UpdatePipelineSchema>;

/** One change between two compiled versions (v3 → v4), computed in @realentity/storm-steps. */
export type DefinitionChange =
  | { kind: "pipeline"; field: "title" | "acronym" | "description" | "app" | "trigger" | "view" | "needs"; before: unknown; after: unknown }
  | { kind: "limit"; stepType: string; before?: string; after?: string }
  | { kind: "policy"; list: "allowedDomains" | "allowedRecipients"; added: string[]; removed: string[] }
  | { kind: "step-added"; stepId: string; type: string; autoInserted: boolean }
  | { kind: "step-removed"; stepId: string; type: string; autoInserted: boolean }
  | { kind: "step-moved"; stepId: string; from: number; to: number }
  | { kind: "step-changed"; stepId: string; field: string; before: unknown; after: unknown };

export interface DefinitionDiff {
  changes: DefinitionChange[];
  /** One line per change, for PipelineVersion.changeSummary and the review screen. */
  summary: string;
}

/** What a pipeline's LLM calls cost (M17-T3): its runs of the last `days`, and per month on its schedule. */
export interface PipelineCostView {
  days: number;
  runs: number;
  /** Of them, dry runs (they cost the same). */
  dryRuns: number;
  totalUsd: number;
  /** The average of its real runs; of its dry runs when it has no real ones yet. Null: no runs. */
  perRunUsd: number | null;
  /** How often its schedule fires in 30 days; null when it isn't scheduled. */
  runsPerMonth: number | null;
  /** perRunUsd × runsPerMonth: what enabling the schedule costs a month, as far as the past runs tell. */
  perMonthUsd: number | null;
}

export interface CompilePipelineResponse {
  result: CompileResult;
  diff?: DefinitionDiff;
}

/** A JSON Schema (draft 2020-12) of a step's input or output, as `z.toJSONSchema` gives it. */
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  additionalProperties?: JsonSchema | boolean;
  pattern?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  [key: string]: unknown;
}

/** A step type of the catalog, as the review screen and the step builder (M36) describe it. */
export interface StepTypeView {
  type: string;
  description: string;
  sideEffect: boolean;
  headed: boolean;
  /** M36: the part of its type before the dot (email, data, notify…), how the builder groups steps. */
  category: string;
  /** M36: its `with`, and what it gives its later steps, as JSON Schema. */
  input: JsonSchema;
  output: JsonSchema;
  /** Its output may hold an LLM's text: never a side effect's target. */
  llmOutput: boolean;
  /** Input fields that name an outside target (side effects), and of what kind. */
  targets: Record<string, string>;
  /** Input fields that may hold {{cred:name}}: all of them (true), these, or none. */
  credentials: boolean | string[];
  /** Output fields of an LLM step that come from the page, not the LLM (a form's address): they may be targets. */
  pageFields: string[];
  /** Inputs shown on its card though not required (http.fetch's url). */
  primary: string[];
}

/** M36-T4: what {{trigger}} holds, by event, and for a webhook: for the step builder's data picker. */
export interface TriggerDataView {
  events: Record<string, JsonSchema>;
  webhook: JsonSchema;
}

export interface PipelineSummaryView {
  pipelineId: string;
  name: string;
  /** M74-T2c2: what a text names it by (`app/acronym` from another App's). */
  acronym: string;
  enabled: boolean;
  essential: boolean;
  /**
   * M54: its current version acts without asking at its gates when the user starts it (Run, a button, /run); only
   * targets written in it. Off again with a new version.
   */
  autoApprove: boolean;
  /** null: never saved (only a draft so far). */
  currentVersion: number | null;
  hasDraft: boolean;
  /** The App it belongs to (its current version's, else its draft's), under the App's name now; null: none. */
  app: { appId: string; name: string; acronym: string } | null;
  /** In the list of pipelines only; null: it has no real run yet. */
  lastRun?: LastRunView | null;
  dateCreated: string;
  dateUpdated: string;
}

export interface PipelineVersionSummaryView {
  pipelineVersionId: string;
  version: number;
  changeSummary: string | null;
  dateCreated: string;
}

export interface PipelineVersionView extends PipelineVersionSummaryView {
  definition: CompiledDefinition;
  policy: CompiledPolicy;
}

export interface PipelineDetailView extends PipelineSummaryView {
  current: PipelineVersionView | null;
  /** Not saved yet; it only gets dry runs. */
  draft: PipelineVersionView | null;
  /** Saved versions, newest first. */
  versions: PipelineVersionSummaryView[];
  /** Its LLM cost: the last 30 days, per run, per month on its schedule (M17-T3). */
  cost: PipelineCostView;
}

/** A pipeline's webhook (M12-T2). The secret is in the answer to creating or rotating it, and never again. */
export interface WebhookView {
  /** Where it is received: POST /hooks/<webhookId>. */
  path: string;
  /** The address to give the caller (the hooks address of Settings → Telegram + /<webhookId>); null without it. */
  url: string | null;
  lastCalledAt: string | null;
  dateCreated: string;
  /** Only right after it was created or rotated. */
  secret?: string;
}
