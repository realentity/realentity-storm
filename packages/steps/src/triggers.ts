import { entityItem, isEventTrigger, isWebhookTrigger, readAppSource, type CompiledDefinition, type Trigger, type TriggerEventName } from "@realentity/storm-shared";
import { z } from "zod";
import { EmailMessageSchema, TelegramFileSchema } from "./catalog";

/** {{trigger.*}} of each event (M12-T1): what the worker puts in, and what the compiler checks references against. */
export const TRIGGER_DATA: Record<TriggerEventName, z.ZodObject> = {
  "run.finished": z.object({
    runId: z.string(),
    pipeline: z.string(),
    status: z.enum(["DONE", "FAILED"]),
    summary: z.string().nullable(),
    /** Each step's output by step id (forEach steps: the list of their items' outputs). */
    outputs: z.record(z.string(), z.unknown()),
  }),
  "recipe.broken": z.object({
    site: z.string(),
    recipe: z.string(),
    version: z.number().int(),
    reason: z.string(),
    fixProposed: z.boolean(),
  }),
  "email.classified": z.object({ label: z.string(), reason: z.string(), message: EmailMessageSchema }),
  "flow.later": z.object({
    /** What the flow.later step gave. Written by a pipeline (maybe from LLM text), so never a target. */
    data: z.unknown(),
    key: z.string().nullable(),
    scheduledAt: z.string(),
    scheduledByRunId: z.string().nullable(),
  }),
  "entity.changed": z.object({
    app: z.string(),
    type: z.string(),
    key: z.string(),
    /** The entity now: what a pipeline read from pages, feeds or emails, so never a target. Typed by the App's type. */
    item: z.record(z.string(), z.unknown()),
    /** Before the change; null when it was just added. */
    before: z.record(z.string(), z.unknown()).nullable(),
    /** The fields that changed (all of them when it was added). */
    changed: z.array(z.string()),
    /** M81: token, a program with one of the user's access tokens (through the public API). */
    by: z.enum(["pipeline", "me", "token"]),
    /** M81: the access token that made it (its id and name), when by: token. */
    token: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
    /** Its stage's move in this change (M32); null when it didn't move. */
    stage: z.object({ from: z.string().nullable(), to: z.string() }).nullable(),
  }),
  "telegram.command": z.object({
    command: z.string(),
    /** What follows the command: the user's own words, data, never a target. */
    text: z.string(),
    /** A photo or a file sent with it, for file.keep's `telegram`; null without one. */
    file: TelegramFileSchema.nullable(),
    messageId: z.number().int(),
    sentAt: z.string(),
  }),
  "entity.action": z.object({
    app: z.string(),
    type: z.string(),
    key: z.string(),
    /** The entity, fields of mine over what pipelines wrote. A target only when its type is mine (M32). */
    item: z.record(z.string(), z.unknown()),
    /** The button's label. */
    action: z.string(),
  }),
};

export const WEBHOOK_DATA = z.object({
  /** The JSON body, or its text when it isn't JSON. Untrusted: anyone holding the secret wrote it. */
  body: z.unknown(),
  /** X-GitHub-Event or X-Event, when sent. */
  event: z.string().nullable(),
  receivedAt: z.string(),
});

/** {{trigger}}'s schema for a pipeline's trigger; null when it has none (manual, schedule). */
export function triggerDataSchema(trigger: Trigger): z.ZodObject | null {
  if (isEventTrigger(trigger)) return TRIGGER_DATA[trigger.on];
  if (isWebhookTrigger(trigger)) return WEBHOOK_DATA;
  return null;
}

/**
 * Which {{trigger.*}} values may be a side effect's target (docs/design.md §1.4: targets come from data, never from LLM
 * text): an email's own addresses. A webhook body is written by whoever calls it, and a
 * finished run's outputs may be LLM text, so neither is.
 */
export function triggerTargetIssue(trigger: Trigger, source: string): string | null {
  if (isEventTrigger(trigger)) {
    if (trigger.on === "email.classified" && source.startsWith("trigger.message.")) return null;
    if (trigger.on === "flow.later") return `{{${source}}} can't be a target: a flow.later's data is written by a pipeline, maybe from LLM text`;
    if (trigger.on === "telegram.command") return `{{${source}}} can't be a target: a message's text is data, not an address`;
    if (trigger.on === "entity.changed" || trigger.on === "entity.action") {
      return `{{${source}}} can't be a target: a data item holds what a pipeline read from pages, feeds or emails (only a field of it, {{trigger.item.<field>}}, approved at the gate in Storm, or a type of mine can be)`;
    }
    return `{{${source}}} can't be a target: only an email's own addresses (email.classified) can`;
  }
  if (isWebhookTrigger(trigger)) return `{{${source}}} can't be a target: a webhook's body is written by whoever calls it`;
  return `{{${source}}} is only available in a pipeline triggered by an event or a webhook`;
}

/** What is real to try a pipeline with (@realentity/storm-db's realEvent finds it). */
export interface TryEvent {
  /** {{trigger}} of its last real run. */
  last?: Record<string, unknown> | null;
  /** flow.later: a start scheduled for it. */
  scheduled?: { data: Record<string, unknown>; key: string | null; fireAt: Date; scheduledByRunId: string | null } | null;
  /** entity.changed, entity.action: an item of the type, as kept in its App. */
  entity?: { app: string; appSource: string | null; type: string; key: string; value: unknown; mine: unknown; stage: string | null } | null;
}

/**
 * {{trigger}} for a dry run of a pipeline started by an event or a webhook. What is real first: the event its last real
 * run got (while it still has this trigger's shape), a start flow.later scheduled for it, an item of the type it
 * watches. Else an example of what that event brings, shaped by the trigger's own filters (its first status, label,
 * pipeline, site): nothing in it is real, example.com addresses and "example" ids. Null for a pipeline without a
 * trigger event (manual, schedule).
 */
export function exampleTriggerData(trigger: Trigger, real: TryEvent = {}): Record<string, unknown> | null {
  if (isWebhookTrigger(trigger)) return real.last && WEBHOOK_DATA.safeParse(real.last).success ? real.last : madeUpTriggerData(trigger);
  if (!isEventTrigger(trigger)) return null;
  if (real.last && TRIGGER_DATA[trigger.on].safeParse(real.last).success) return real.last;
  if (trigger.on === "flow.later" && real.scheduled) {
    const { data, key, fireAt, scheduledByRunId } = real.scheduled;
    return { data, key, scheduledAt: fireAt.toISOString(), scheduledByRunId };
  }
  return entityEvent(trigger, real.entity) ?? madeUpTriggerData(trigger);
}

/** entity.changed or entity.action about a real item of the type it watches; null for another trigger or no item. */
function entityEvent(trigger: Trigger, entity: TryEvent["entity"]): Record<string, unknown> | null {
  if (!isEventTrigger(trigger) || (trigger.on !== "entity.changed" && trigger.on !== "entity.action")) return null;
  if (!entity || entity.type !== (trigger.type ?? entity.type)) return null;
  const item = itemOf(entity);
  const base = { app: entity.app, type: entity.type, key: entity.key, item };
  if (trigger.on === "entity.action") return { ...base, action: "Example" };
  const stage = trigger.stage ? { from: null, to: trigger.stage } : null;
  return { ...base, before: null, changed: trigger.field ? [trigger.field] : Object.keys(item), by: "me", stage };
}

/** An entity as a trigger carries it: what pipelines wrote, its fields of mine over it, its stage in its stage field. */
function itemOf(entity: NonNullable<TryEvent["entity"]>): Record<string, unknown> {
  let field: string | undefined;
  try {
    field = entity.appSource ? readAppSource(entity.appSource).types[entity.type]?.stages?.field : undefined;
  } catch {
    field = undefined;
  }
  return entityItem(entity.value, entity.mine, field ? { field, value: entity.stage } : undefined);
}

function madeUpTriggerData(trigger: Trigger): Record<string, unknown> | null {
  const now = new Date().toISOString();
  if (isWebhookTrigger(trigger)) return { body: { example: true }, event: null, receivedAt: now };
  if (!isEventTrigger(trigger)) return null;
  switch (trigger.on) {
    case "run.finished":
      return {
        runId: "00000000-0000-4000-8000-00000000e001",
        pipeline: trigger.pipeline,
        status: trigger.status?.[0] ?? "DONE",
        summary: "An example run (dry run)",
        outputs: {},
      };
    case "recipe.broken":
      return {
        site: trigger.site ?? "example.com",
        recipe: "example_search",
        version: 1,
        reason: "An example: the list wasn't found (dry run)",
        fixProposed: false,
      };
    case "email.classified":
      return {
        label: trigger.label?.[0] ?? "example",
        reason: "An example email (dry run)",
        message: {
          uid: 1,
          messageId: "<example@mail.example.com>",
          threadId: "<example@mail.example.com>",
          inReplyTo: null,
          references: [],
          from: "someone@example.com",
          fromName: "Someone Example",
          replyTo: "someone@example.com",
          to: ["me@example.com"],
          cc: [],
          subject: "An example email",
          date: now,
          text: "This is an example email for a dry run. Nothing in it is real.",
          attachments: [],
        },
      };
    case "flow.later":
      return { data: {}, key: null, scheduledAt: now, scheduledByRunId: null };
    case "entity.changed":
      return {
        app: "Example",
        type: trigger.type,
        key: "example",
        item: {},
        before: null,
        changed: trigger.field ? [trigger.field] : [],
        by: "pipeline",
        stage: trigger.stage ? { from: null, to: trigger.stage } : null,
      };
    case "entity.action":
      return { app: "Example", type: trigger.type ?? "Example", key: "example", item: {}, action: "Example" };
    case "telegram.command":
      return { command: trigger.command, text: "An example message (dry run)", file: null, messageId: 1, sentAt: now };
  }
}

/** What to look up for a dry run of this pipeline (@realentity/storm-db's realEvent): its starts, its App's type. */
export function tryEventWanted(definition: CompiledDefinition): { later?: boolean; entityType?: string; appId?: string; app?: string } {
  const trigger = definition.trigger;
  if (!isEventTrigger(trigger)) return {};
  if (trigger.on === "flow.later") return { later: true };
  if ((trigger.on === "entity.changed" || trigger.on === "entity.action") && trigger.type) {
    return { entityType: trigger.type, ...(definition.refs?.appId ? { appId: definition.refs.appId } : {}), ...(definition.app ? { app: definition.app } : {}) };
  }
  return {};
}
