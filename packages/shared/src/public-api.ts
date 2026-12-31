import { z } from "zod";
import { CONDITION_OPS } from "./conditions";

/**
 * M81-T2 (notes: public API): what `/api/v1` takes and gives for an App's data items. The same services as the web
 * app's pages, behind the token's grants: an App, type or item the grants don't name is a 404, like one that isn't
 * there.
 */

export const PUBLIC_ITEMS_LIMIT_MAX = 500;
export const PUBLIC_WHERE_MAX = 20;
export const PUBLIC_VALUES_MAX = 200;

/** A field by its name, or a dotted path into it (`company.name`): letters, digits and `_` only. */
const FieldPath = z
  .string()
  .max(200)
  .regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/, "a field's name, or a dotted path into it");

export const PublicConditionSchema = z
  .object({ field: FieldPath, op: z.enum(CONDITION_OPS), value: z.unknown() })
  .strict()
  .refine((condition) => JSON.stringify(condition.value ?? null).length <= 2000, { message: "a condition's value is too long", path: ["value"] });

/**
 * A list's query, as query parameters: `where` a JSON array of conditions (data.read's: field, op, value), `sort` a
 * field (`-` first: descending; `@firstSeen`, `@lastSeen`), a page by `limit` and `offset`.
 */
export const PublicItemsQuerySchema = z
  .object({
    where: z
      .string()
      .max(20_000)
      .optional()
      .transform((text, context) => {
        if (text === undefined || text === "") return [];
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          context.addIssue({ code: "custom", message: "where: a JSON array of { field, op, value }" });
          return z.NEVER;
        }
        const result = z.array(PublicConditionSchema).max(PUBLIC_WHERE_MAX).safeParse(parsed);
        if (!result.success) {
          for (const issue of result.error.issues) context.addIssue({ code: "custom", message: `where.${issue.path.join(".")}: ${issue.message}` });
          return z.NEVER;
        }
        return result.data;
      }),
    sort: z
      .string()
      .max(201)
      .regex(/^-?(@firstSeen|@lastSeen|[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*)$/, "a field, maybe after -; or @firstSeen, @lastSeen")
      .optional(),
    limit: z.coerce.number().int().min(1).max(PUBLIC_ITEMS_LIMIT_MAX).default(100),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  })
  .strict();
export type PublicItemsQuery = z.output<typeof PublicItemsQuerySchema>;

/** An item's values to add or change: its fields by name. A missing field stays as it is; null clears it. */
export const PublicItemValuesSchema = z
  .object({
    values: z
      .record(z.string().max(100), z.unknown())
      .refine((values) => Object.keys(values).length > 0, { message: "name at least one field" })
      .refine((values) => Object.keys(values).length <= PUBLIC_VALUES_MAX, { message: `at most ${PUBLIC_VALUES_MAX} fields` }),
  })
  .strict();
export type PublicItemValues = z.output<typeof PublicItemValuesSchema>;

export interface PublicTypeSummary {
  typeId: string;
  acronym: string;
  title: string;
}

export interface PublicAppView {
  appId: string;
  acronym: string;
  name: string;
  /** The types the token's grants show. */
  types: PublicTypeSummary[];
  /** Whether the token may start the App's pipelines. */
  run: boolean;
}

export interface PublicFieldView {
  name: string;
  label: string | null;
  /** Its kind (text, number, date, ref, list, …). */
  type: string;
  required: boolean;
  /** A field of mine (or every field of a type of mine): written only with changeMine. */
  mine: boolean;
  /** enum and list of text: the values it may take. */
  values: string[] | null;
  /** ref and list of ref: the type it points at. */
  to: string | null;
}

export interface PublicTypeView extends PublicTypeSummary {
  /** The field that is each item's key. */
  key: string;
  /** A type of mine: every item the user's own, written only with changeMine. */
  mine: boolean;
  /** Whether items are added and deleted by hand (a type of mine, or a list with `add`); else only pipelines do. */
  addedByHand: boolean;
  stages: { field: string; states: string[]; initial: string } | null;
  fields: PublicFieldView[];
  /** What the token may do with it. */
  rights: { read: boolean; write: boolean; changeMine: boolean };
}

export interface PublicItemView {
  key: string;
  /** Its fields (encrypted ones and credentials are never served). */
  values: Record<string, unknown>;
  stage: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** M81-T3: starting a run, as the Run button does: nothing to send (no input; no dry run, which could show a past event). */
export const PublicRunRequestSchema = z.object({}).strict();
export type PublicRunRequest = z.output<typeof PublicRunRequestSchema>;

/** M81-T3: a run a token started. */
export interface PublicRunView {
  runId: string;
  pipelineId: string;
  /** The pipeline's name. */
  pipeline: string;
  /** QUEUED, RUNNING, WAITING_FOR_USER, DONE, FAILED or ABORTED. */
  status: string;
  /** The step it is at, or ended at; null before the first. */
  step: string | null;
  /** A proposal of it waits for your approval in Storm (its gate). */
  waitingForApproval: boolean;
  /** What it says it did (as History shows it). Never its steps' outputs: they may hold what the token can't read. */
  summary: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface PublicItemsView {
  items: PublicItemView[];
  /** How many match, all pages together. */
  total: number;
  offset: number;
  limit: number;
}
