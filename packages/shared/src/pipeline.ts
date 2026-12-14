import { defaultTimeZone, isTimeZone } from "./time-zone";
import { z } from "zod";
import { AcronymSchema, ENTITY_FIELD, ENTITY_FIELD_HINT, PipelineRefSchema, titleSchema, TYPE_NAME, TYPE_NAME_HINT } from "./app";
import { HOST_PATTERN } from "./credentials";
import { NeedsSchema } from "./needs";
import { acronymFromTitle } from "./storm-signature";

/**
 * Pipeline definition (docs/design.md §2.2): what a pipeline is authored as (YAML or JSON) before compilation.
 * This schema checks structure only. Step inputs (`with`) are checked by the compiler in @realentity/storm-steps against the
 * step catalog, because they may contain {{references}} to earlier steps.
 */

/** Step ids are used in references ({{search.items}}), so no dots; `item`, `cred` and `trigger` are reserved. */
export const STEP_ID = /^[a-z][a-zA-Z0-9_]{0,39}$/;
export const RESERVED_STEP_IDS = ["item", "cred", "trigger"] as const;

/**
 * A reference: {{step.field.sub}}, {{item.field}} (inside forEach) or {{cred:name}} (credential, resolved by the worker).
 * Captured as words between single runs of spaces, so the spaces around it match one way only: no slow backtracking
 * on text like "{{    …" without its closing braces.
 */
export const REFERENCE = /\{\{\s*([^{}\s]+(?:\s+[^{}\s]+)*)\s*\}\}/g;
/** A value that is exactly one reference, so it passes the referenced value as it is (not as text). */
export const WHOLE_REFERENCE = /^\{\{\s*([^{}\s]+(?:\s+[^{}\s]+)*)\s*\}\}$/;

/**
 * M52-T9: transforms after a reference's path, applied to its value: `{{x | base64}}` (the text as base64, UTF-8) and
 * `{{x | sealedBox: key.json.key}}` (sealed to a base64 public key another reference gives, libsodium's crypto_box_seal:
 * what GitHub wants a secret in). An encrypted field's value is transformed only as http.request sends it.
 */
export const TRANSFORMS = {
  base64: { argument: false, description: "the text as base64 (UTF-8)" },
  sealedBox: {
    argument: true,
    description: "sealed to the base64 public key the argument refers to (libsodium crypto_box_seal), as base64",
  },
} as const;
export type TransformName = keyof typeof TRANSFORMS;

export interface Transform {
  name: string;
  /** A reference's path (`key.json.key`), for a transform that takes one. */
  argument?: string;
}

/** A reference's text ("item.value | sealedBox: key.json.key") as its path and its transforms, in order. */
export function parseReference(raw: string): { path: string; transforms: Transform[] } {
  const [path = "", ...pipes] = raw.split("|").map((part) => part.trim());
  return {
    path,
    transforms: pipes.map((pipe) => {
      const colon = pipe.indexOf(":");
      return colon < 0 ? { name: pipe } : { name: pipe.slice(0, colon).trim(), argument: pipe.slice(colon + 1).trim() };
    }),
  };
}

/** Every path a reference reads: its own, then its transforms' arguments. */
export function referencePaths(raw: string): string[] {
  const { path, transforms } = parseReference(raw);
  return [path, ...transforms.flatMap((t) => (t.argument ? [t.argument] : []))];
}

/** Five-field cron: minute hour day-of-month month day-of-week. */
const CRON = /^(\S+\s+){4}\S+$/;


/** What happens in Storm that can start a pipeline (M12-T1); the event's data is {{trigger.*}} in its steps. */
export const TRIGGER_EVENTS = [
  "run.finished",
  "recipe.broken",
  "email.classified",
  "flow.later",
  "entity.changed",
  "entity.action",
  "telegram.command",
] as const;

/** M49: a Telegram command's name, as Telegram takes it: lowercase letters, digits and _, at most 32. */
export const TELEGRAM_COMMAND = /^[a-z0-9_]{1,32}$/;

/** M49: the Storm bot's own commands, with what they do; a pipeline's command is never one of them. */
export const BUILT_IN_COMMANDS: readonly { command: string; description: string }[] = [
  { command: "run", description: "Start a pipeline: /run <pipeline>" },
  { command: "status", description: "What runs, what waits" },
  { command: "inbox", description: "The proposals waiting for you" },
  { command: "pause", description: "Kill switch on: nothing runs or acts" },
  { command: "resume", description: "Kill switch off" },
  { command: "new", description: "A new chat with the pipeline builder" },
  { command: "edit", description: "Change a pipeline with the builder: /edit <pipeline>" },
  { command: "help", description: "What the bot does" },
  { command: "start", description: "What the bot does" },
];
export type TriggerEventName = (typeof TRIGGER_EVENTS)[number];

const list = <T extends z.ZodType>(schema: T) => z.array(schema).min(1).optional();

export const EventTriggerSchema = z.discriminatedUnion("on", [
  z
    .object({
      on: z.literal("run.finished"),
      pipeline: PipelineRefSchema.describe("the pipeline whose runs start this one, by acronym (another App's: app/pipeline)"),
      status: list(z.enum(["DONE", "FAILED"])).describe("default: only runs that finished DONE"),
    })
    .strict()
    .describe("another pipeline's run ended. {{trigger.*}}: runId, pipeline, status, summary, outputs (by step id); never a target"),
  z
    .object({ on: z.literal("recipe.broken"), site: z.string().trim().toLowerCase().min(1).optional().describe("a host") })
    .strict()
    .describe("a website recipe stopped matching its site. {{trigger.*}}: site, recipe, version, reason, fixProposed"),
  z
    .object({ on: z.literal("email.classified"), label: list(z.string().min(1)).describe("only these labels") })
    .strict()
    .describe("an email.classify step labelled an email, one event each. {{trigger.*}}: label, reason, message (the email: its addresses may be targets)"),
  // M14-T3
  z
    .object({ on: z.literal("flow.later") })
    .strict()
    .describe("another pipeline's flow.later fired. {{trigger.*}}: data (what it gave; never a target), key, scheduledAt"),
  // M30, M32 (by the user; stage)
  z
    .object({
      on: z.literal("entity.changed"),
      type: z.string().regex(TYPE_NAME, TYPE_NAME_HINT),
      field: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT).optional().describe("only changes of this field"),
      stage: z.string().trim().min(1).max(40).optional().describe("only a move into this stage"),
    })
    .strict()
    .describe(
      "a data item of the pipeline's App was added or changed, by a pipeline's data.save or by the user. {{trigger.*}}: " +
        "type, key, item, before (null when added), changed (field names), by, stage (from, to)",
    ),
  // M32
  z
    .object({ on: z.literal("entity.action"), type: z.string().regex(TYPE_NAME, TYPE_NAME_HINT).optional() })
    .strict()
    .describe("a data item's button on its page. {{trigger.*}}: type, key, item, action"),
  /** M49: only from the user's own chat, and only while the pipeline is on; one pipeline per command. */
  z
    .object({
      on: z.literal("telegram.command"),
      command: z
        .string()
        .regex(TELEGRAM_COMMAND, "lowercase letters, digits and _, at most 32, e.g. task")
        .describe(`never one of the bot's own: ${BUILT_IN_COMMANDS.map((b) => b.command).join(", ")}`),
      description: z.string().trim().min(3).max(200).optional().describe("in the bot's menu"),
    })
    .strict()
    .refine((t) => !BUILT_IN_COMMANDS.some((b) => b.command === t.command), { message: "that is one of the Storm bot's own commands", path: ["command"] })
    .describe(
      "the user sends /task Buy milk to the Storm bot, maybe as a photo's caption. {{trigger.*}}: text (what follows " +
        "it, never a target), file (a photo or file sent with it, for file.keep's telegram)",
    ),
]);
export type EventTrigger = z.infer<typeof EventTriggerSchema>;

/**
 * A call from the Internet (M12-T2): `hmac-sha256` checks a GitHub-style X-Hub-Signature-256 over the body,
 * `token` an Authorization: Bearer header. The body is {{trigger.body}}.
 */
export const WebhookTriggerSchema = z
  .object({ webhook: z.enum(["hmac-sha256", "token"]).describe("hmac-sha256: a GitHub-style signature; token: a bearer token") })
  .strict()
  .describe("an HTTP call from the internet. {{trigger.*}}: body, event, receivedAt; never a target");
export type WebhookTrigger = z.infer<typeof WebhookTriggerSchema>;

export const ScheduleTriggerSchema = z
  .object({
    schedule: z.string().trim().regex(CRON, 'a five-field cron expression, e.g. "0 8 * * 1-5"').describe("a five-field cron"),
    /** Without one: the server's zone (TZ), see defaultTimeZone. */
    tz: z
      .string()
      .default(defaultTimeZone)
      .refine(isTimeZone, "an IANA time zone, e.g. Europe/London")
      .describe("an IANA time zone: the user's (the default) unless they say otherwise"),
  })
  .describe("on a schedule");

export const TriggerSchema = z.union([z.literal("manual").describe("Run, or /run <name> on Telegram (the default)"), ScheduleTriggerSchema, EventTriggerSchema, WebhookTriggerSchema]);
export type Trigger = z.infer<typeof TriggerSchema>;

export function isEventTrigger(trigger: Trigger): trigger is EventTrigger {
  return typeof trigger === "object" && "on" in trigger;
}

export function isWebhookTrigger(trigger: Trigger): trigger is WebhookTrigger {
  return typeof trigger === "object" && "webhook" in trigger;
}

export const PipelineStepSchema = z
  .object({
    id: z
      .string()
      .regex(STEP_ID, "letters, digits and _, starting with a lowercase letter (max 40)")
      .refine((id) => !(RESERVED_STEP_IDS as readonly string[]).includes(id), "is reserved")
      .describe(`lowercase start, letters, digits and _; not ${RESERVED_STEP_IDS.join(", ")}`),
    type: z.string().regex(/^[a-z]+\.[a-zA-Z]+$/, "a step type from the catalog, e.g. llm.score").describe("a step type from the index"),
    forEach: z
      .string()
      .regex(WHOLE_REFERENCE, 'a single reference to a list, e.g. "{{search.items}}"')
      .optional()
      .describe('"{{stepId.listField}}": once per item, {{item}} the current one'),
    // M13
    when: z
      .string()
      .regex(WHOLE_REFERENCE, 'a single reference, e.g. "{{save.added}}"')
      .optional()
      .describe(
        "runs only when this value isn't empty (a non-empty list or text, true, a number other than 0); otherwise it is " +
          "skipped, and so is every later step that uses its output",
      ),
    with: z.record(z.string(), z.unknown()).default({}).describe("the step's parameters, nothing else"),
    retries: z.number().int().min(0).max(5).optional().describe("for a flaky step that isn't a side effect"),
    // M54-T5
    onError: z
      .enum(["stop", "continue"])
      .optional()
      .describe("with forEach, continue: an item that fails is recorded and the others still run; default stop: the run fails"),
  })
  .strict()
  .refine((step) => step.onError !== "continue" || step.forEach !== undefined, {
    message: "onError: continue is for a step with forEach: the other items go on",
    path: ["onError"],
  });
export type PipelineStep = z.infer<typeof PipelineStepSchema>;

/** "10/day" or "3/hour": at most N executions of a step type per window. */
export const LIMIT = /^(\d{1,5})\/(hour|day)$/;

export const PipelinePolicySchema = z
  .object({
    allowedDomains: z
      .array(z.string().trim().toLowerCase().regex(HOST_PATTERN, "an exact host or *.host"))
      .default([])
      .describe("the hosts its steps read and send to: each site a step reads goes here"),
    allowedRecipients: z.array(z.email().toLowerCase()).default([]).describe("fixed recipients; usually not needed"),
  })
  .strict();
export type PipelinePolicy = z.infer<typeof PipelinePolicySchema>;

const PipelineObjectSchema = z
  .object({
    title: titleSchema(100).describe("what people read; changed freely"),
    acronym: AcronymSchema.optional().describe("its key: how other pipelines and buttons name it; never changed; proposed from the title when left out"),
    description: z.string().max(2000).optional().describe("one sentence"),
    // M30, M74-T2c1: by the App's acronym.
    app: AcronymSchema.optional().describe("the App it belongs to, by its acronym: its steps write, read and watch that App's types"),
    trigger: TriggerSchema.default("manual"),
    steps: z.array(PipelineStepSchema).min(1).max(50).describe("in order"),
    limits: z
      .record(z.string().describe("side-effect step type"), z.string().regex(LIMIT, '"N/day" or "N/hour"'))
      .default({})
      .describe('{ "email.send": "20/day" }'),
    policy: PipelinePolicySchema.default({ allowedDomains: [], allowedRecipients: [] }),
    /** M50: a slot a step uses without one here is added by the compiler, from where it is used. */
    needs: NeedsSchema.optional().describe("the credentials and settings it needs, by slot ({{cred:github}}, {{setting.repository}}); the user chooses which fill them"),
  })
  .strict();
// M74-T2d: `title:`, as a pipeline is written (`name:` was read as it until then).
export const PipelineDefinitionSchema = PipelineObjectSchema;
export type PipelineDefinition = z.infer<typeof PipelineObjectSchema>;

/**
 * M74-T7b: a pipeline's acronym: as its text has it (a saved one's always does: Storm writes it in), else the one its
 * title proposes, as a new pipeline gets.
 */
export function pipelineAcronym(pipeline: Pick<PipelineDefinition, "title" | "acronym">): string {
  return pipeline.acronym ?? acronymFromTitle(pipeline.title) ?? "pipeline";
}

/** A step after compilation: defaults applied, and marked when the compiler inserted it (gates). */
export interface CompiledStep extends PipelineStep {
  autoInserted?: boolean;
}

export interface CompiledDefinition extends Omit<PipelineDefinition, "steps"> {
  steps: CompiledStep[];
  /** M39-T2: what it names, by id, as resolved when it was saved. Absent in versions saved before M39. */
  refs?: DefinitionRefs;
}

/**
 * M39-T2: the App and the pipelines a definition names (`app:`, run.finished's `pipeline`, flow.later's `pipeline`),
 * by id: what runs it uses, so a rename breaks nothing. The names stay in the definition, as written.
 */
export interface DefinitionRefs {
  appId?: string;
  /** A pipeline's name as written → its id. A name with no pipeline yet isn't in it: looked up by name when it runs. */
  pipelines: Record<string, string>;
  /**
   * M74-T5c: the App's types it names (`namedTypes`), by acronym, each with its id and all its fields' and states' ids,
   * as the App kept them when it was saved: a run stops at one removed and made again since. Absent before M74-T5c.
   */
  types?: Record<string, HeldTypeIds>;
  /** M74-T6a2: the topics it names (`namedTopics`), acronym → id, as they were when it was saved. Absent before. */
  topics?: Record<string, string>;
  /** M74-T6b2: the documents it names (`namedDocuments`), acronym → id, as they were when it was saved. Absent before. */
  documents?: Record<string, string>;
  /** M74-T6c2: the site recipes it names (`namedRecipes`), acronym → id, as they were when it was saved. Absent before. */
  recipes?: Record<string, string>;
  /**
   * M74-T6d2: the collections it names (`namedCollections`) that were there when it was saved, acronym → id. One made
   * later (by its first run) isn't in it. Absent before.
   */
  collections?: Record<string, string>;
}

/** M74-T6a2: the steps that name topics: a list of them (`topics:`), or the one a draft uses (`topic:`). */
const TOPIC_LISTS = ["topic.match", "topic.extract", "topic.tidy", "git.changes", "drive.changes"];
const TOPIC_ONE = ["email.draftReply", "email.draftFollowUp"];

/** M74-T6a2: the topics a definition names, by acronym, each with where (a draft's "auto" and "none" name none). */
export function namedTopics(definition: Pick<PipelineDefinition, "steps">): { acronym: string; path: string }[] {
  const named: { acronym: string; path: string }[] = [];
  definition.steps.forEach((step, i) => {
    const topics: unknown = step.with?.topics;
    if (TOPIC_LISTS.includes(step.type) && Array.isArray(topics)) {
      topics.forEach((acronym, j) => {
        if (typeof acronym === "string") named.push({ acronym, path: `steps[${i}].with.topics[${j}]` });
      });
    }
    const topic: unknown = step.with?.topic;
    if (TOPIC_ONE.includes(step.type) && typeof topic === "string" && topic !== "auto" && topic !== "none") {
      named.push({ acronym: topic, path: `steps[${i}].with.topic` });
    }
  });
  return named;
}

/** M74-T6b2: the steps that name stored documents, and in which of their inputs (one, or a list of them). */
const DOCUMENT_ONE: Record<string, string[]> = { "browser.mapForm": ["document", "cv"], "file.read": ["document"] };
const DOCUMENT_LISTS: Record<string, string[]> = { "browser.agent": ["documents"] };

/** M74-T6b2: the stored documents a definition names, by acronym, each with where (a template names none yet). */
export function namedDocuments(definition: Pick<PipelineDefinition, "steps">): { acronym: string; path: string }[] {
  const named: { acronym: string; path: string }[] = [];
  const add = (value: unknown, path: string) => {
    if (typeof value === "string" && !value.includes("{{")) named.push({ acronym: value, path });
  };
  definition.steps.forEach((step, i) => {
    for (const key of DOCUMENT_ONE[step.type] ?? []) add(step.with?.[key], `steps[${i}].with.${key}`);
    for (const key of DOCUMENT_LISTS[step.type] ?? []) {
      const list: unknown = step.with?.[key];
      if (Array.isArray(list)) list.forEach((value, j) => add(value, `steps[${i}].with.${key}[${j}]`));
    }
  });
  return named;
}

/**
 * M74-T6c2: the steps that read with site recipes, and in which of their inputs (one, or a list of them). browser.teach
 * isn't one: it makes the recipe it names (or its next version), so it names one by acronym when it runs.
 */
const RECIPE_ONE: Record<string, string[]> = { "browser.details": ["recipe"] };
const RECIPE_LISTS: Record<string, string[]> = { "browser.extract": ["recipes"] };

/** M74-T6c2: the site recipes a definition reads with, by acronym, each with where (a template names none yet). */
export function namedRecipes(definition: Pick<PipelineDefinition, "steps">): { acronym: string; path: string }[] {
  const named: { acronym: string; path: string }[] = [];
  const add = (value: unknown, path: string) => {
    if (typeof value === "string" && !value.includes("{{")) named.push({ acronym: value, path });
  };
  definition.steps.forEach((step, i) => {
    for (const key of RECIPE_ONE[step.type] ?? []) add(step.with?.[key], `steps[${i}].with.${key}`);
    for (const key of RECIPE_LISTS[step.type] ?? []) {
      const list: unknown = step.with?.[key];
      if (Array.isArray(list)) list.forEach((value, j) => add(value, `steps[${i}].with.${key}[${j}]`));
    }
  });
  return named;
}

/** M74-T6d2: the steps that name a collection of the user's (M77-T4: data.history only), and in which input. */
const COLLECTION_ONE: Record<string, string[]> = {
  "data.history": ["collection"],
};

/** M74-T6d2: the collections a definition names, by acronym, each with where (a template names none yet). */
export function namedCollections(definition: Pick<PipelineDefinition, "steps">): { acronym: string; path: string }[] {
  const named: { acronym: string; path: string }[] = [];
  definition.steps.forEach((step, i) => {
    for (const key of COLLECTION_ONE[step.type] ?? []) {
      const value: unknown = step.with?.[key];
      if (typeof value === "string" && !value.includes("{{")) named.push({ acronym: value, path: `steps[${i}].with.${key}` });
    }
  });
  return named;
}

/** M74-T5c: a type's id and its fields' and states' ids (by acronym), as a pipeline's version holds them. */
export interface HeldTypeIds {
  id: string;
  fields: Record<string, string>;
  states: Record<string, string>;
}

/**
 * M74-T5c: the types a definition names: its entity trigger's, and data.save's, data.read's, data.dedupe's
 * (`againstType`) and file.keep's `type`, as written. An App's own or a use of another's: the caller tells them apart.
 */
export function namedTypes(definition: Pick<PipelineDefinition, "trigger" | "steps">): string[] {
  const names = new Set<string>();
  const trigger = definition.trigger;
  if (typeof trigger === "object" && "on" in trigger && (trigger.on === "entity.changed" || trigger.on === "entity.action") && trigger.type) {
    names.add(trigger.type);
  }
  for (const step of definition.steps) {
    const named = step.type === "data.dedupe" ? step.with?.againstType : ["data.save", "data.read", "file.keep"].includes(step.type) ? step.with?.type : undefined;
    if (typeof named === "string" && !named.includes("{{")) names.add(named);
  }
  return [...names];
}

/** M39-T2: the pipelines a definition names: run.finished's trigger, flow.later's steps (a written name, not a template). */
export function namedPipelines(definition: Pick<PipelineDefinition, "trigger" | "steps">): string[] {
  const names = new Set<string>();
  const trigger = definition.trigger;
  if (typeof trigger === "object" && "on" in trigger && trigger.on === "run.finished") names.add(trigger.pipeline);
  for (const step of definition.steps) {
    const target = step.type === "flow.later" ? step.with?.pipeline : undefined;
    if (typeof target === "string" && !target.includes("{{")) names.add(target);
  }
  return [...names];
}

/** What side-effect steps may target, enforced at run time (docs/design.md §2.2 "Policy"). */
export interface CompiledPolicy {
  /** Static allowlists: the definition's policy plus literal targets found in steps. */
  allowedDomains: string[];
  allowedRecipients: string[];
  /** Targets that must come from an earlier step's actual output, never from LLM text. */
  provenance: ProvenanceRule[];
  /**
   * M47: the ids of the checks (http.check, net.check) whose address is a field of mine of an App entity, which the
   * user typed: only these may reach a private, LAN or Tailscale address. Set by the compiler alone.
   */
  privateHosts?: string[];
  /**
   * M59-T6: the ids of the reads (http.fetch) whose address is a field of mine of an App entity (a Feed's url the user
   * typed): its host may be read though not in allowedDomains, still only at a public address. Set by the compiler alone.
   */
  ownHosts?: string[];
}

export type TargetKind = "domain" | "recipient";

export interface ProvenanceRule {
  stepId: string;
  field: string;
  kind: TargetKind;
  /** The reference path the value must come from, e.g. "fetch.from" or "item.applyUrl". */
  source: string;
  /**
   * M59-T5: the value is a field of a data item of this type of the App, which pipelines write: not checked against a
   * step's output, but against the App's approvals of it (known), else approved at this gate in Storm, ticked.
   */
  data?: string;
}

export interface CompileIssue {
  /** Where in the definition, e.g. "steps[2].with.items". */
  path: string;
  message: string;
}

export type CompileResult =
  { ok: true; definition: CompiledDefinition; policy: CompiledPolicy; warnings: CompileIssue[] } | { ok: false; errors: CompileIssue[] };

/**
 * M74-T2d: a pipeline as people see it outside its App: under its App's title, then its own ("Tables · Growth"). Its
 * title alone may repeat (in two Apps): shown so, it doesn't. M77-T3c1: one titled as its App (a small App of its own)
 * by that title once. M77-T6: every pipeline is in an App, so it is always given.
 */
export function shownPipeline(pipeline: { name: string; app: { name: string } }): string {
  return pipeline.app && pipeline.app.name !== pipeline.name ? `${pipeline.app.name} · ${pipeline.name}` : pipeline.name;
}
