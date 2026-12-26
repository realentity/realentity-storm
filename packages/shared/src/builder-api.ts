import { z } from "zod";
import { AcronymSchema } from "./app";
import { type PipelineSuggestionView } from "./learning-api";
import { type ProposedMapping } from "./map-to";
import { type CompiledDefinition, type CompiledPolicy, type CompileIssue } from "./pipeline";
import { type DefinitionDiff } from "./pipeline-api";
import { type RunDetailView } from "./runs-api";

/** A chat about one pipeline (docs/design.md §2.5), or without one to describe a new pipeline (docs/design.md §2.1). */
export const CreateBuilderChatSchema = z
  .object({
    pipelineId: z.uuid().optional(),
    /** M34: a chat about an App: changing it (and its pipelines) from a sentence. */
    appId: z.uuid().optional(),
    /** M72-T9: a question about the pipeline's runs: the chat only reads, it can't change anything. */
    readOnly: z.boolean().optional(),
  })
  .strict()
  .refine((c) => !(c.pipelineId && c.appId), "a chat is about a pipeline or an App, not both")
  .refine((c) => !c.readOnly || c.pipelineId, "a question about runs is about a pipeline");
export type CreateBuilderChatRequest = z.infer<typeof CreateBuilderChatSchema>;

export const BuilderChatFilterSchema = z.object({ pipelineId: z.uuid().optional(), appId: z.uuid().optional() }).strict();
export type BuilderChatFilter = z.infer<typeof BuilderChatFilterSchema>;

export const BuilderMessageSchema = z
  .object({
    text: z.string().trim().min(1).max(4000),
    /** A reflection suggestion to turn into a diff (docs/design.md §2.5); saving the result marks it done. */
    suggestionId: z.uuid().optional(),
    /**
     * M38-T5: sent from an editor: what it has open (not saved yet) and what the user is on there ("step fetch, input
     * sinceDays"). The builder changes the draft, not the saved version.
     */
    editor: z
      .object({ source: z.string().max(200_000), focus: z.string().max(300).optional() })
      .strict()
      .optional(),
  })
  .strict();
export type BuilderMessageRequest = z.infer<typeof BuilderMessageSchema>;

/**
 * M72-T3: the plan, grown from M70-T2's brief: what the builder will make (the App with its types and the fields that
 * matter, its pages, each pipeline: what starts it, what it does, what waits for me, what it sends), for a change what
 * changes and what stays as it is, what I set up after, and what Storm can't do of what I asked. A new idea is built only
 * after I agree to it. Stated again, whole, when I change my mind: the latest is what is current, shown beside the chat.
 * M74-T7c: its App, types and pipelines each by acronym (what is matched with the parts, never changed) and title (for
 * people: a rename doesn't change which part it is).
 */
export const BuilderPlanSchema = z
  .object({
    summary: z.string().trim().min(1).max(500).describe("One or two sentences: what it is for."),
    app: z
      .object({
        acronym: AcronymSchema.describe("Its acronym: a saved App's as it has it; a new one's, the one it will be written with."),
        title: z.string().trim().min(1).max(60),
        types: z
          .array(
            z
              .object({
                acronym: AcronymSchema.describe("Its key in the App's types."),
                title: z.string().trim().min(1).max(40),
                about: z.string().trim().min(1).max(300).describe("What one is, what identifies it, its stages if it has any."),
                fields: z.array(z.string().trim().min(1).max(120)).max(30).describe("The fields that matter, in words: which ones I type."),
              })
              .strict(),
          )
          .max(20),
        pages: z.array(z.string().trim().min(1).max(200)).max(20).default([]).describe("Its pages and reports, in words: a board of Papers by stage."),
      })
      .strict()
      .optional()
      .describe("Left out for a pipeline in a small App of its own."),
    pipelines: z
      .array(
        z
          .object({
            acronym: AcronymSchema.describe("Its acronym: a saved pipeline's as it has it; a new one's, the one it will be written with."),
            title: z.string().trim().min(1).max(80),
            trigger: z.string().trim().min(1).max(200).describe("What starts it, in words: every day at 7:00, when a Bill is saved, a button."),
            does: z.string().trim().min(1).max(600).describe("What it reads and does, in order."),
            waitsForMe: z.string().trim().max(300).optional().describe("What waits for my approval before it happens."),
            sends: z.string().trim().max(300).optional().describe("What it sends or changes outside, and to whom (where the address comes from)."),
          })
          .strict(),
      )
      .max(10),
    changes: z
      .array(z.string().trim().min(1).max(300))
      .max(20)
      .default([])
      .describe("For a change of what exists: what changes, each in words (add vat, money, to Receipt; Read receipts fills it)."),
    touches: z
      .array(
        z
          .object({
            part: z.string().trim().min(1).max(130).describe("The App's acronym, or a pipeline's (another App's pipeline: app/pipeline)."),
            at: z
              .array(z.string().trim().min(1).max(200))
              .min(1)
              .max(40)
              .describe("The places in it, as edit_part names them, no wider than the change needs: each covers all that is in it."),
          })
          .strict(),
      )
      .max(20)
      .optional()
      .describe(
        "With changes, always: every place they add, change or remove in the parts that are there (types.Receipt.fields.vat, " +
          "pages[list: Receipt].columns, steps.save.with; a new step as steps.<its id>). A new part needs none. Nothing else " +
          "may change: what you change is compared with these.",
      ),
    keeps: z.array(z.string().trim().min(1).max(300)).max(20).default([]).describe("For a change: what stays as it is."),
    setup: z.array(z.string().trim().min(1).max(200)).max(10).default([]).describe("What I set up after saving: an account, a credential, a setting."),
    cannot: z.array(z.string().trim().min(1).max(300)).max(10).default([]).describe("What of what I asked Storm can't do, said plainly."),
    // M72-T8: a chat's earlier messages aren't sent again; these are what carries over of them.
    decisions: z
      .array(z.string().trim().min(1).max(200))
      .max(20)
      .default([])
      .describe(
        "What was decided in this chat that the rest doesn't say, each with why when there is one (weekly, not daily: one " +
          "email a week is enough; no Telegram). Keep the earlier ones that still hold: older messages aren't shown again.",
      ),
  })
  .strict();
export type BuilderPlan = z.output<typeof BuilderPlanSchema>;

/** M72-T3: a part of the plan: planned; built (in the chat's draft or its proposal); saved (that saved). */
export type BuilderPlanPartStatus = "planned" | "built" | "saved";

/** M72-T5: a rough estimate of what building the plan's parts that aren't built yet costs. */
export interface BuilderEstimateView {
  parts: number;
  lowUsd: number;
  highUsd: number;
}

/** M72-T3: the chat's plan as it is now: its latest version, and how far each of its parts is. */
export interface BuilderPlanView {
  /** 1 for the first plan stated in the chat, one more for each time it was stated again. */
  version: number;
  plan: BuilderPlan;
  /** M74-T7c: by acronym, as the plan names them, with their titles there. */
  parts: { kind: "app" | "pipeline"; acronym: string; title: string; status: BuilderPlanPartStatus }[];
  /** M72-T5: null: every part is built (or it has none), or the model has no price. */
  estimate: BuilderEstimateView | null;
  dateUpdated: string;
}

/** open: can be saved; saved: became a version; superseded: a later proposal in the chat replaced it. */
export type BuilderProposalStatus = "open" | "saved" | "superseded";

/**
 * M72-T4: a proposal checked when its message ended, nothing run: whether its parts and what they affect fit together.
 * Errors: what Save would refuse. Warnings: what it would ask about first.
 */
export interface BuilderCheckView {
  errors: CompileIssue[];
  warnings: string[];
  /** M72-T6: what the message changed that the plan it was held to doesn't say; left out: nothing, or no plan held it. */
  beyond?: string[];
}

/** A definition the builder proposed. It compiled when proposed; saving compiles it again. */
export interface BuilderProposalView {
  status: BuilderProposalStatus;
  /** One line from the builder: what it does or what changed. */
  summary: string;
  /** As authored (YAML), for the editor; gates the compiler inserts are not in it. */
  source: string;
  definition: CompiledDefinition;
  policy: CompiledPolicy;
  warnings: CompileIssue[];
  /** Against the pipeline's current version as it is now; null for a new pipeline. */
  diff: DefinitionDiff | null;
  /** M72-T4: null for a proposal from before it. */
  check: BuilderCheckView | null;
  savedVersion: number | null;
  /** M75-T5: its mappers, field by field, to check before it is saved. */
  mappings: ProposedMapping[];
}

/**
 * M34: an App the builder proposed with its pipelines, saved together or not at all. Each compiled against the App
 * when proposed, and again when saved; the App's other pipelines too.
 */
export interface AppProposalView {
  status: BuilderProposalStatus;
  summary: string;
  /**
   * M72-T10 (references by id): `appId`/`pipelineId`, the saved one it changes (null: a new one), with its name now
   * (`nameNow`), which the proposal may change.
   */
  app: { name: string; source: string; isNew: boolean; changes: string[]; appId: string | null; nameNow: string | null };
  pipelines: {
    name: string;
    source: string;
    isNew: boolean;
    changes: string[];
    pipelineId: string | null;
    nameNow: string | null;
    /** M75-T5: its mappers, field by field, to check before Save all. */
    mappings: ProposedMapping[];
    /** M75-T5: once saved, the pipeline's id (null before, and for a proposal saved before it). */
    savedPipelineId: string | null;
  }[];
  /** M70-T4: what changed since the draft's last version (changed in place; M72-T2: from any chat about the App); null: the first one. */
  changedSince: string[] | null;
  /** M67-T7: what its pipelines need set up before they run (an email account, Telegram, a recipe), as said. */
  setup: string[];
  /** M72-T4: null for a proposal from before it. */
  check: BuilderCheckView | null;
  /** Once saved: the App's id. */
  savedAppId: string | null;
}

/** M72-T9: a tool an answer used: which, what it named (a part, a step, a run), and whether it failed. */
export interface BuilderStepView {
  tool: string;
  about: string;
  failed: boolean;
}

export interface BuilderMessageView {
  messageId: string;
  role: "user" | "assistant";
  text: string;
  /** M72-T9: the tools it used, in order, shown folded under the answer; none for the user's messages. */
  steps: BuilderStepView[];
  proposal: BuilderProposalView | null;
  /** M34: an App and its pipelines proposed together. */
  appProposal: AppProposalView | null;
  /** M72-T3: the plan it stated in this message (M70-T2's brief), and which version of the chat's plan that is. */
  plan: { version: number; plan: BuilderPlan } | null;
  /** The builder's last attempt didn't compile (M7-U1): what the compiler said. */
  compileErrors: CompileIssue[] | null;
  /** The turn failed (API error, token cap, refusal). */
  error: string | null;
  costUsd: number | null;
  dateCreated: string;
}

export interface BuilderChatSummaryView {
  chatId: string;
  pipelineId: string | null;
  /** M34: the App this chat changes. */
  appId: string | null;
  /** M72-T9: a question about runs: it only reads. */
  readOnly: boolean;
  /** The first message, shortened. */
  title: string;
  model: string;
  dateCreated: string;
  dateUpdated: string;
}

/** M72-T9: the turn running in a chat, as it goes: written after each of its calls, and when it begins a part. */
export interface BuilderTurnView {
  startedAt: string;
  calls: number;
  /** What its calls cost so far, and their tokens (for a model without a price). */
  costUsd: number;
  tokens: number;
  /** What it is doing now ("building the pipeline \"Weekly news\""); null: answering. */
  doing: string | null;
  /** The parts it has built so far, by name. */
  built: string[];
}

export interface BuilderChatView extends BuilderChatSummaryView {
  pipelineName: string | null;
  /** The pipeline's saved version the proposals are compared with; null: none yet (saving makes v1). */
  currentVersion: number | null;
  /** Tokens this chat's calls used, against its limit while `costCapUsd` is null (Settings → AI). */
  tokensUsed: number;
  tokenCap: number;
  costUsd: number;
  /** M72-T5: what the chat may cost (Settings → AI); null: its model has no price, and tokens are its limit. */
  costCapUsd: number | null;
  messages: BuilderMessageView[];
  /** M72-T9: the turn running now; null: none. */
  turn: BuilderTurnView | null;
  /** M72-T5: what one message may cost (Settings → AI); null: its model has no price. */
  messageCapUsd: number | null;
  /** M72-T3: the plan as it is now, shown beside the chat; null before one is stated. */
  plan: BuilderPlanView | null;
  /** Open reflection suggestions for the pipeline (docs/design.md §2.5). */
  suggestions: PipelineSuggestionView[];
  /** A model is set up: Claude or a model server, on, in Settings → AI (M62). */
  available: boolean;
}

export interface BuilderDryRunResponse {
  chat: BuilderChatView;
  run: RunDetailView;
}
