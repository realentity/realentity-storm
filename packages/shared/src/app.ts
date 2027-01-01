import { parse as parseYaml } from "yaml";
import { NeedsSchema } from "./needs";
import { APP_CATEGORY_MAX } from "./app-category";
import { z } from "zod";
import { HOST_PATTERN } from "./credentials";
import { CONDITION_OPS } from "./conditions";
import { holdsSealed, isSealed } from "./sealed";
import { safeLink, VIEW_ICONS } from "./view";
import { ACRONYM, ACRONYM_MAX, acronymFromTitle, keyAcronym } from "./storm-signature";
import type { SystemAppKey } from "./system-apps";

/**
 * An App (M30): what belongs together (Job Search, Bills), with its data types. Its pipelines say `app: <name>` and
 * write, read and watch entities of its types; the compiler checks them against the App's current version.
 */

/** "Job Search": how pipelines refer to it. */
export const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;

/**
 * M74-T2c1: an App's or pipeline's acronym in its text: its key, `snake_case`, never changed (storm-signature.ts).
 * Optional when it is made: Storm proposes one from the title and writes it into the saved text.
 */
export const AcronymSchema = z
  .string()
  .trim()
  .max(ACRONYM_MAX)
  .regex(ACRONYM, "snake_case: lowercase letters and digits in words joined by _, starting with a letter (e.g. reading_list)");

/**
 * M74-T2c2: a pipeline named in a text (a button's `run:`, run.finished's and flow.later's `pipeline`): by its acronym,
 * its own App's (M77-T3c2: only); `app/pipeline`, another App's.
 */
export interface PipelineRef {
  /** The App's acronym when written `app/pipeline`; null: bare. */
  app: string | null;
  acronym: string;
}


/** M74-T2c2: what a pipeline reference names; null: it isn't one. */
export function readPipelineRef(text: string): PipelineRef | null {
  const parts = text.trim().split("/");
  if (parts.length > 2 || !parts.every((part) => part.length <= ACRONYM_MAX && ACRONYM.test(part))) return null;
  return parts.length === 2 ? { app: parts[0], acronym: parts[1] } : { app: null, acronym: parts[0] };
}

export const PipelineRefSchema = z
  .string()
  .trim()
  .refine((text) => readPipelineRef(text) !== null, 'a pipeline\'s acronym (e.g. "send_reminder"), or another App\'s as app/pipeline');

/** M74-T2c1: a title, what people read: any text on one line. */
export function titleSchema(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\n\r\t]*$/, "one line");
}

/** "job": a type's acronym, by which pipelines write and read it (M74-T4b2: snake_case, as every acronym). */
export const TYPE_NAME = /^(?=.{1,64}$)[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
/**
 * A field of an entity by dotted path ("salary", "company.name"), as M27's columns: each part an acronym of at most 64
 * characters (M74-T4b2).
 */
export const ENTITY_FIELD = /^(?!.*[^.]{65})[a-z][a-z0-9]*(?:_[a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:_[a-z0-9]+)*){0,3}$/;
/** M74-T4b2: what a check of a type's or a field's name says, for people and the builder. */
export const TYPE_NAME_HINT = 'a type name, e.g. "bill" or "job_offer": snake_case';
export const ENTITY_FIELD_HINT = 'a field name, e.g. "due_date" or "company.name": snake_case';

export const FIELD_KINDS = [
  "text",
  "longtext",
  "number",
  "money",
  "date",
  "datetime",
  "url",
  "email",
  "yesno",
  "enum",
  "list",
  "file",
  "image",
  "ref",
  "credential",
] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

/** M46: kinds whose value is a stored file, uploaded on the form; the entity holds only its reference. */
export const FILE_KINDS: readonly FieldKind[] = ["file", "image"];

/** A stored file as an entity holds it (M46): never its bytes. */
export interface FileRef {
  id: string;
  name: string;
  mime: string;
  size: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A file's reference, or null: what a form sends (its id) and what an entity keeps ({ id, … }). */
export function fileRefId(value: unknown): string | null {
  const id = typeof value === "string" ? value : value && typeof value === "object" ? (value as { id?: unknown }).id : null;
  return typeof id === "string" && UUID.test(id) ? id.toLowerCase() : null;
}

/** The reference an entity keeps, when the value is one. */
export function asFileRef(value: unknown): FileRef | null {
  if (!value || typeof value !== "object") return null;
  const { id, name, mime, size } = value as Record<string, unknown>;
  return fileRefId(id) && typeof name === "string" && typeof mime === "string" && typeof size === "number" ? { id: id as string, name, mime, size } : null;
}

/** Kinds a key can be: one that names the entity as text. */
const KEY_KINDS: readonly FieldKind[] = ["text", "url", "email", "number"];

/** Field values an entity must have: one, or one of a list (a button's `when`, a total's, a due date's `unless`). */
const Conditions = z.record(
  z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT).describe("field"),
  z.union([z.string().max(60), z.boolean(), z.array(z.string().max(60)).min(1)]),
);

/** M56: kinds a field's `when` looks at: the form shows the field while they have its values. */
const WHEN_KINDS: readonly FieldKind[] = ["enum", "yesno"];

/**
 * M76: Storm's controls a field may say, besides its kind's default (never written): how it is read, entered and
 * filtered, all three, wherever it is shown. By acronym; `select` takes its source inline (below).
 */
export const FIELD_CONTROLS = ["buttons", "switch", "chips", "calendar", "select"] as const;
export type FieldControlName = (typeof FIELD_CONTROLS)[number];

/**
 * M76: a select whose choices are another data type's data items (a query of the App's data, as a page's source was in
 * M65): on a ref, the data items it may point at (`from` its `to`); on a text field, a value of one (`value`).
 */
export const SelectSourceSchema = z
  .object({
    from: z.string().regex(TYPE_NAME, TYPE_NAME_HINT).optional().describe("the type its choices are data items of; a ref's is its `to`"),
    where: z
      .array(z.object({ field: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT), op: z.enum(CONDITION_OPS), value: z.unknown() }).strict())
      .max(10)
      .optional()
      .describe("which of them, as data.read's"),
    sort: z
      .string()
      .regex(/^-?(@firstSeen|@lastSeen|[A-Za-z_][\w.-]*)$/, '"field" or "-field", e.g. name')
      .optional(),
    display: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT).optional().describe("the field each is shown by; default its title"),
    value: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT).optional().describe("a text field: the field of the chosen one it holds; default its key"),
    limit: z.number().int().min(1).max(500).default(200),
  })
  .strict();
export type SelectSource = z.output<typeof SelectSourceSchema>;

const FieldControlSchema = z.union([
  z.enum(["buttons", "switch", "chips", "calendar"]),
  z.object({ select: SelectSourceSchema }).strict().describe("a select of another type's data items"),
]);
export type FieldControl = z.output<typeof FieldControlSchema>;

/** M76: a field's control by its acronym; null: its kind's default. */
export function controlOf(field: Pick<EntityField, "control">): FieldControlName | null {
  if (field.control === undefined) return null;
  return typeof field.control === "string" ? field.control : "select";
}

/** M76: the controls a field may say (its kind's default is never written). */
export function controlsFor(field: Pick<EntityField, "type" | "of" | "values" | "encrypted">): readonly FieldControlName[] {
  if (field.encrypted) return [];
  if (field.type === "enum") return ["buttons"];
  if (field.type === "yesno") return ["switch"];
  if (field.type === "date" || field.type === "datetime") return ["calendar"];
  if (field.type === "ref" || (field.type === "list" && field.of === "ref") || field.type === "text") return ["select"];
  if (field.type === "list") return field.values ? ["buttons"] : ["chips"];
  return [];
}

/**
 * M76-T5: how a field is read, entered and filtered with its control (or its kind's default), in a few words: the
 * designer's one-line preview of a control.
 */
export function controlFaces(field: Pick<EntityField, "type" | "of" | "values" | "encrypted" | "control">): { read: string; enter: string; filter: string } {
  const control = controlOf(field);
  const faces = (read: string, enter: string, filter: string) => ({ read, enter, filter });
  switch (field.type) {
    case "enum":
      return control === "buttons" ? faces("a badge", "a row of buttons", "buttons") : faces("a badge", "a select", "a dropdown");
    case "yesno":
      return control === "switch" ? faces("yes / no", "a switch", "buttons") : faces("yes / no", "a select", "a dropdown");
    case "date":
    case "datetime":
      return control === "calendar" ? faces("the date", "a date input", "a month calendar") : faces("the date", "a date input", "a date input");
    case "ref":
      return control === "select" ? faces("its title", "a select of its source", "a dropdown of its source") : faces("its title", "a select", "a dropdown");
    case "list":
      if (field.of === "ref")
        return control === "select" ? faces("their titles", "picks of its source", "a dropdown of its source") : faces("their titles", "picks", "a dropdown");
      if (field.values) return control === "buttons" ? faces("chips", "a toggle button each", "chips") : faces("chips", "a checkbox each", "chips");
      return control === "chips" ? faces("chips", "a tag input", "chips") : faces("comma-separated", "one per line", "a dropdown");
    case "text":
      if (control === "select") return faces("the text", "a select of its source", "a dropdown of its source");
      return faces("the text", "a text input", "not filtered");
    default:
      return faces("as its kind", "as its kind", "not filtered");
  }
}

/** M76: a select's source as a query: on a ref, of its `to`; else its `from`. */
export function selectSourceOf(field: Pick<EntityField, "control" | "to">): SelectSource | null {
  if (field.control === undefined || typeof field.control === "string") return null;
  const source = field.control.select;
  return { ...source, ...(source.from === undefined && field.to ? { from: field.to } : {}) };
}

export const EntityFieldSchema = z
  .object({
    // M46 (file, image), M55 (ref), M56 (list of ref), M57 (credential), M65 (list of text)
    type: z
      .enum(FIELD_KINDS)
      .describe(
        "money: with `currency`; file, image: uploaded on the form or kept by a pipeline's file.keep; ref: a data item of " +
          "the type `to` (it holds its key); list: of ref or of text (`of`); credential: one of the user's credentials " +
          "(`for` its host), only on a type of mine",
      ),
    label: z.string().trim().min(1).max(40).optional(),
    required: z.boolean().default(false),
    // M32's forms
    mine: z.boolean().default(false).describe("the user's to set, on the form; a pipeline never writes it"),
    values: z
      .array(z.string().trim().min(1).max(60))
      .min(1)
      .max(50)
      .optional()
      .describe("enum: the values it may take; a list of text: the only values its items may be (several picked)"),
    currency: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT).optional().describe("money: the text field holding its currency code"),
    // M55
    to: z.string().regex(TYPE_NAME, TYPE_NAME_HINT).optional().describe("ref, list of ref: the type it points at"),
    // M56 (list of ref), M65 (list of text)
    of: z
      .enum(["ref", "text"])
      .optional()
      .describe("list: of refs, in the order picked ({ type: list, of: ref, to: Path }), or of text (tags)"),
    // M65
    unique: z.boolean().optional().describe("list of text: each value once, the first spelling kept (default true)"),
    caseSensitive: z.boolean().optional().describe('list of text: "Home" and "home" differ (default false)'),
    // M56
    match: z
      .string()
      .regex(ENTITY_FIELD, ENTITY_FIELD_HINT)
      .optional()
      .describe("ref: picked only among those whose field of this name is this data item's (an Entry's path among its project's: match: project)"),
    /**
     * M57: the field holds one of the user's credentials, by id; a pipeline gets it as a handle, opened only as
     * http.fetch or http.request sends it to a host the credential allows.
     */
    for: z
      .string()
      .regex(HOST_PATTERN, "a host, e.g. api.github.com")
      .optional()
      .describe("credential: the host it is for (api.github.com), sent only there"),
    // M56
    when: Conditions.optional().describe("on the form only while other fields (enum, yesno) have these values; required only then"),
    // M55, M57
    help: z.string().trim().min(1).max(1000).optional().describe("a line under its input on the form: what to write there"),
    // M48
    auto: z
      .boolean()
      .optional()
      .describe("the key only (text): Storm makes it when a data item is added, so a task's or a note's title can change"),
    /**
     * M52: sealed in the database like a credential (docs/design.md §7); a pipeline holds it as a handle that prints
     * `***`, opened only by the worker as an `http.request` sends it.
     */
    encrypted: z
      .boolean()
      .optional()
      .describe("a secret the App keeps (a token to send elsewhere): never shown, sent only by http.request; text or longtext, naming nothing"),
    // M76
    control: FieldControlSchema.optional().describe(
      "how it is read, entered and filtered everywhere, when not its kind's default: enum buttons; yesno switch; list of text chips (with values: buttons); date calendar; ref or text { select: { from, where, sort, display, value } }",
    ),
  })
  .strict();
export type EntityField = z.output<typeof EntityFieldSchema>;

/** M56: a ref, or a list of refs: it points at entities of its type `to`. */
export function isRefField(field: Pick<EntityField, "type" | "of">): boolean {
  return field.type === "ref" || (field.type === "list" && field.of === "ref");
}

/** M65: a list of text (tags). */
export function isTextList(field: Pick<EntityField, "type" | "of">): boolean {
  return field.type === "list" && field.of === "text";
}

/** M65: the fields of a type whose list values match without case: its lists of text that aren't `caseSensitive`. */
export function caselessFields(type: Pick<DataType, "fields">): Set<string> {
  return new Set(
    Object.entries(type.fields)
      .filter(([, field]) => isTextList(field) && field.caseSensitive !== true)
      .map(([name]) => name),
  );
}

/** M65: the longest value of a list of text, and how many values it keeps. */
const TEXT_LIST_ITEM_MAX = 200;
const LIST_MAX = 200;

/**
 * M65: a list of text as saved: values trimmed, empty ones dropped, each once (the first spelling kept; without case
 * unless `caseSensitive`), unless `unique: false`. One value given as text is a one-item list (a field that was one
 * value before, like Tasks' `tag`).
 */
export function cleanTextList(field: Pick<EntityField, "unique" | "caseSensitive">, value: unknown): string[] | null {
  const values: unknown[] | null = typeof value === "string" ? [value] : null;
  const entries = values ?? (Array.isArray(value) ? value : null);
  if (entries === null) return null;
  const texts: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const text = textEntry(entry);
    if (text === null) return null;
    if (text === "") continue;
    const id = field.caseSensitive === true ? text : text.toLowerCase();
    if (field.unique !== false && seen.has(id)) continue;
    seen.add(id);
    texts.push(text);
  }
  return texts.slice(0, LIST_MAX);
}

/** A value of a list of text, trimmed; null: not text. */
function textEntry(entry: unknown): string | null {
  if (typeof entry === "string") return entry.trim().slice(0, TEXT_LIST_ITEM_MAX);
  return typeof entry === "number" && Number.isFinite(entry) ? String(entry) : null;
}

/**
 * M65: an entity's lists of text as lists, also when saved as one value before the field became a list (Tasks'
 * `tag`, once an enum). Changes the item in place; other fields as they are.
 */
export function withTextLists<T extends Record<string, unknown>>(type: Pick<DataType, "fields">, item: T): T {
  for (const [name, field] of Object.entries(type.fields)) {
    if (!isTextList(field)) continue;
    const value = entityValueAt(item, name);
    if (typeof value === "string") setAt(item, name, value.trim() === "" ? [] : [value.trim()]);
  }
  return item;
}

/** M56: does an entity (or a form's values) have what a field's `when` asks for? A field without one always applies. */
export function fieldApplies(field: Pick<EntityField, "when">, values: Record<string, unknown>): boolean {
  return Object.entries(field.when ?? {}).every(([name, wanted]) => {
    const value = entityValueAt(values, name);
    const text = typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "";
    return Array.isArray(wanted) ? wanted.includes(text) : text === String(wanted);
  });
}

/** M56: a field's `of`, `match` and `when`, against the other fields of its type. */
function checkFieldOptions(
  fields: Record<string, EntityField>,
  name: string,
  field: EntityField,
  key: string,
  issue: (path: string[], message: string) => void,
): void {
  if (field.of && field.type !== "list")
    issue(["of"], field.of === "ref" ? "only a list holds refs: type: list, of: ref" : "only a list holds text values: type: list, of: text");
  for (const option of ["unique", "caseSensitive"] as const) {
    if (field[option] !== undefined && !isTextList(field)) issue([option], `only a list of text has ${option}: type: list, of: text`);
  }
  if (field.match !== undefined) {
    const other = fields[field.match];
    if (!isRefField(field)) issue(["match"], "only a ref picks among the ones that match");
    else if (field.match === name) issue(["match"], "a ref matches another field of its type");
    else if (other?.type !== "ref") issue(["match"], `"${field.match}" isn't a ref field of this type`);
  }
  if (!field.when) return;
  if (name === key) issue(["when"], "the key is always on the form");
  for (const [other, wanted] of Object.entries(field.when)) {
    const by = fields[other];
    if (!by || other === name) issue(["when", other], `"${other}" isn't another field of this type`);
    else if (!WHEN_KINDS.includes(by.type)) issue(["when", other], `a field shows by an enum or a yes/no field: "${other}" is ${by.type}`);
    else if (by.type === "enum") {
      for (const value of Array.isArray(wanted) ? wanted : [wanted]) {
        if (!by.values?.includes(String(value)))
          issue(["when", other], `"${String(value)}" isn't one of ${other}'s values (${by.values?.join(", ")})`);
      }
    }
  }
}

/** M57: the type's credential fields, by name. */
export function credentialFields(type: Pick<DataType, "fields">): string[] {
  return Object.entries(type.fields)
    .filter(([, field]) => field.type === "credential")
    .map(([name]) => name);
}

/** M52: kinds a field may be encrypted on. */
export const ENCRYPTABLE_KINDS: readonly FieldKind[] = ["text", "longtext"];

/** M52: the type's encrypted fields, by name. */
export function encryptedFields(type: Pick<DataType, "fields">): string[] {
  return Object.entries(type.fields)
    .filter(([, field]) => field.encrypted === true)
    .map(([name]) => name);
}

/** M48: a key Storm makes (an `auto` key): 12 lowercase letters and digits. */
export function newKey(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

/** M48: the type's key is made by Storm. */
export function autoKey(type: Pick<DataType, "key" | "fields">): boolean {
  return type.fields[type.key]?.auto === true;
}

export const STAGE_ACTORS = ["me", "pipeline"] as const;
export type StageActor = (typeof STAGE_ACTORS)[number];
// M74-T4b2: a state is an acronym, as a type and a field; its title is in `titles`.
const STATE = z.string().regex(TYPE_NAME, 'a state, e.g. "in_review": snake_case');

// An entity's stage (M32). The date it first reached each state is kept.
export const StagesSchema = z
  .object({
    field: z
      .string()
      .regex(TYPE_NAME, 'a field name, e.g. "status"')
      .describe("the field that holds it, e.g. status: not one of `fields`; pages and pipelines read it as an enum of `states`"),
    label: z.string().trim().min(1).max(40).optional(),
    initial: STATE,
    states: z.array(STATE).min(2).max(20),
    // M74-T4b1
    titles: z
      .record(STATE, titleSchema(40))
      .optional()
      .describe("what people read for a state, where its acronym says too little; default made from it (to_read: To read)"),
    moves: z
      .array(
        z
          .object({
            from: z.union([STATE, z.array(STATE).min(1)]),
            to: z.array(STATE).min(1),
            by: z.array(z.enum(STAGE_ACTORS)).min(1).default(["me"]).describe("me: the user, on its page; pipeline: a data.save with stage"),
          })
          .strict(),
      )
      .min(1)
      .max(40),
  })
  .strict()
  .describe("where a data item is (new, applied, interview…), moved only as `moves` allow and by whom");
export type Stages = z.output<typeof StagesSchema>;

/** Can `by` move an entity from `from` to `to`? */
export function canMove(stages: Stages, from: string, to: string, by: StageActor): boolean {
  return stages.moves.some((move) => (Array.isArray(move.from) ? move.from : [move.from]).includes(from) && move.to.includes(to) && move.by.includes(by));
}

/** Where `by` may move an entity from its stage, in the order of `states`. */
export function movesFrom(stages: Stages, from: string, by: StageActor): string[] {
  return stages.states.filter((to) => to !== from && canMove(stages, from, to, by));
}

export const DataTypeSchema = z
  .object({
    description: z.string().max(500).optional(),
    // M32
    mine: z
      .boolean()
      .default(false)
      .describe("a type the user writes, on its forms (things to watch, people); pipelines only read it, and a data item of it may be a target"),
    stages: StagesSchema.optional(),
    key: z
      .string()
      .regex(ENTITY_FIELD, ENTITY_FIELD_HINT)
      .describe("the field that identifies a data item (one per key, as data.save's key): text, url, email or number, never mine"),
    // M74-T4b1: its title, what people read; the field it is named by is `titleField` (it was `title`).
    title: titleSchema(60).optional().describe("what people read; default made from its key"),
    titleField: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT).optional().describe("the field it is named by on its page; default the key"),
    fields: z
      .record(z.string().regex(ENTITY_FIELD, 'a field name, e.g. "salary" or "company.name": snake_case').describe("field"), EntityFieldSchema)
      .refine((fields) => Object.keys(fields).length >= 1, "at least one field")
      .refine((fields) => Object.keys(fields).length <= 60, "at most 60 fields"),
  })
  .strict()
  .superRefine((type, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    const names = Object.keys(type.fields);
    const key = type.fields[type.key];
    if (!key) issue(["key"], `"${type.key}" is not one of the fields`);
    else if (!KEY_KINDS.includes(key.type)) issue(["key"], `a key is text, a url, an email or a number, not ${key.type}`);
    else if (key.mine) issue(["key"], "the key is written by pipelines, so it can't be mine");
    else if (key.auto && key.type !== "text") issue(["fields", type.key, "auto"], "a key Storm makes is text");
    if (type.titleField && !type.fields[type.titleField]) issue(["titleField"], `"${type.titleField}" is not one of the fields`);
    for (const [name, field] of Object.entries(type.fields)) {
      const at = ["fields", name];
      if (names.some((other) => other.startsWith(`${name}.`))) issue(at, `"${name}" can't be a field and hold fields too`);
      if (field.type === "enum" && !field.values) issue([...at, "values"], "an enum needs its values");
      if (isRefField(field) && !field.to) issue([...at, "to"], "a ref says which type it points at: to: project");
      if (!isRefField(field) && field.to) issue([...at, "to"], "only a ref (or a list of: ref) points at a type");
      checkFieldOptions(type.fields, name, field, type.key, (path, message) => issue([...at, ...path], message));
      if (field.type !== "enum" && !isTextList(field) && field.values) issue([...at, "values"], "only an enum or a list of text has values");
      // M76: a control its kind has; a select's source is checked with the App's types (checkFieldControls).
      const control = controlOf(field);
      if (control !== null && !controlsFor(field).includes(control)) {
        const allowed = controlsFor(field);
        issue(
          [...at, "control"],
          allowed.length > 0
            ? `a ${field.type}${field.values && field.type === "list" ? " with values" : ""} field takes ${allowed.join(" or ")} (or its default, written as nothing), not ${control}`
            : `a ${field.encrypted ? "encrypted" : field.type} field has only its default control: leave control out`,
        );
      }
      if (field.type === "credential") {
        if (!field.for) issue([...at, "for"], "a credential says the host it is for: for: api.github.com");
        if (!type.mine) issue(at, "a credential is only on a type of mine: pipelines never write which one it is");
        if (name === type.key || name === type.titleField) issue(at, "a credential doesn't name the data item");
        if (field.encrypted) issue([...at, "encrypted"], "a credential is kept as one already");
      } else if (field.for) issue([...at, "for"], "only a credential is for a host");
      if (field.auto && name !== type.key) issue([...at, "auto"], "only the key is made by Storm");
      if (field.encrypted) {
        if (name.includes(".")) issue([...at, "encrypted"], "an encrypted field isn't nested: write it as one name");
        if (!ENCRYPTABLE_KINDS.includes(field.type))
          issue([...at, "encrypted"], `only text and longtext can be encrypted, not ${field.type}`);
        if (name === type.key) issue([...at, "encrypted"], "the key names the data item, so it can't be encrypted");
        if (name === type.titleField) issue([...at, "encrypted"], "the title field is shown, so it can't be encrypted");
        if (Object.values(type.fields).some((other) => other.currency === name))
          issue([...at, "encrypted"], "a currency is shown, so it can't be encrypted");
      }
      if (field.currency !== undefined) {
        if (field.type !== "money") issue([...at, "currency"], "only money has a currency");
        else if (type.fields[field.currency]?.type !== "text")
          issue([...at, "currency"], `"${field.currency}" is not a text field of this type`);
      }
    }
    if (type.stages) {
      const { field, initial, states, moves, titles } = type.stages;
      const state = (value: string, path: (string | number)[]) => {
        if (!states.includes(value)) issue(["stages", ...path], `"${value}" is not one of the states`);
      };
      // Parsing a parsed type again finds the stage's own field (added below): that one is fine.
      const own = type.fields[field];
      const isOwn = own?.type === "enum" && JSON.stringify(own.values) === JSON.stringify(states) && !own.mine && !own.required;
      if (own && !isOwn) issue(["stages", "field"], `"${field}" is already a field: the stage gets its own`);
      if (new Set(states).size !== states.length) issue(["stages", "states"], "each state once");
      state(initial, ["initial"]);
      for (const titled of Object.keys(titles ?? {})) state(titled, ["titles", titled]);
      moves.forEach((move, i) => {
        (Array.isArray(move.from) ? move.from : [move.from]).forEach((from) => state(from, ["moves", i, "from"]));
        move.to.forEach((to, j) => state(to, ["moves", i, "to", j]));
        if (type.mine && move.by.includes("pipeline")) issue(["stages", "moves", i, "by"], "pipelines don't write a type of mine");
      });
    }
  })
  // The stage as an enum field of its states, so pages filter and pipelines read it like any other.
  .transform((type) =>
    type.stages
      ? {
          ...type,
          fields: {
            ...type.fields,
            [type.stages.field]: {
              type: "enum" as const,
              values: type.stages.states,
              required: false,
              mine: false,
              ...(type.stages.label ? { label: type.stages.label } : {}),
            },
          },
        }
      : type,
  );
export type DataType = z.output<typeof DataTypeSchema>;

/** What Storm knows of every entity besides its fields: a list may show, sort and group by them. */
export const ENTITY_META = ["@firstSeen", "@lastSeen"] as const;
const PageField = z.union([z.enum(ENTITY_META), z.string().regex(ENTITY_FIELD, 'a field of the type, e.g. "salary"')]);
const PageMenu = z.object({ label: z.string().trim().min(1).max(30), icon: z.enum(VIEW_ICONS).optional() }).strict();
// A button (M32).
const PageAction = z
  .object({
    label: z.string().trim().min(1).max(30),
    run: PipelineRefSchema.describe("the pipeline it starts, by acronym (another App's: app/pipeline)"),
    confirm: z.string().trim().min(1).max(200).optional().describe("asked first"),
  })
  .strict();

// An entity's button (M32).
const EntityAction = PageAction.extend({
  run: PageAction.shape.run.describe("the pipeline it starts, by acronym, triggered by { on: entity.action } with the data item"),
  when: Conditions.optional().describe("only while its fields have these values (one, or one of a list): { status: favorite }"),
}).strict();
export type EntityActionDef = z.output<typeof EntityAction>;

const PageSort = z.string().regex(/^-?(@firstSeen|@lastSeen|[A-Za-z_][\w.-]*)$/, '"field" or "-field", e.g. -salary');

/** M65: a source's name on its page, by which a control uses it ("tags", "days"). */
export const SOURCE_NAME = /^[a-z][A-Za-z0-9]{0,39}$/;

/**
 * M65: a data source, a page's query of the App's own data items: the distinct values of a field with how many have each (the
 * tags in use; a date's days with `by: day`), or entities of a type (`where`, `sort`), each with an id and a label.
 * Always a collection; how many may be picked is the control's. Evaluated by the api, over the App's own types and (M66) its uses.
 */
export const PageSourceSchema = z.union([
  z
    .object({
      from: z.string().regex(TYPE_NAME, TYPE_NAME_HINT),
      distinct: PageField,
      by: z.literal("day").optional().describe("a date's or a time's day"),
    })
    .strict()
    .describe("the distinct values of a field, with how many have each (the tags in use)"),
  z
    .object({
      from: z.string().regex(TYPE_NAME, TYPE_NAME_HINT),
      where: z
        .array(z.object({ field: PageField, op: z.enum(CONDITION_OPS), value: z.unknown() }).strict())
        .max(10)
        .optional()
        .describe("as data.read's"),
      sort: PageSort.optional(),
      id: PageField.optional().describe("the field that is an item's id; default its key"),
      display: PageField.optional().describe("the field it is shown by; default its title"),
      limit: z.number().int().min(1).max(500).default(200),
    })
    .strict()
    .describe("data items of a type, each with an id and a label"),
]);
export type PageSource = z.output<typeof PageSourceSchema>;

/**
 * M65: how a list's filter is drawn, built into Storm (never an App's own React): a dropdown, buttons or chips of
 * values; a date input or a calendar (a month with its days marked) of days. M76: chosen by its field's control.
 */
export const FILTER_CONTROLS = ["dropdown", "buttons", "chips", "calendar", "date"] as const;
export type FilterControl = (typeof FILTER_CONTROLS)[number];

/** M65: the filter controls of a kind, its default first: a date's days, anything else's values. */
export function filterControlsOf(kind: FieldKind | undefined): readonly FilterControl[] {
  return kind === "date" || kind === "datetime" ? ["date", "calendar"] : ["dropdown", "buttons", "chips"];
}

/**
 * M76: a key a page had and has no more (controls are set on the field): written, the App's check refuses it with what
 * to write instead (`RETIRED_KEYS`). Never in the format the builder reads (described as `RETIRED`).
 */
export const RETIRED = "retired";
const retired = () => z.unknown().optional().describe(RETIRED);
const RETIRED_KEYS = {
  column: "set the control on the field, in its type (tags: { type: list, of: text, control: chips })",
  sources: "a filter's choices come from its field (its values, its days, or its control's select source)",
  controls: "filter by the field (filters: [tags]) and set its control on the field (control: chips, buttons or calendar)",
};

/**
 * M76: a list filters by its fields (`filters: [tags]`), each drawn by its field's control; only `@firstSeen` and
 * `@lastSeen`, not fields, say theirs here: { "@firstSeen": calendar } (default date).
 */
const SeenFilterSchema = z.union([
  z.object({ "@firstSeen": z.enum(["date", "calendar"]) }).strict(),
  z.object({ "@lastSeen": z.enum(["date", "calendar"]) }).strict(),
]);
const PageFilterEntry = z.union([PageField, SeenFilterSchema]);
export type PageFilterEntry = z.output<typeof PageFilterEntry>;

/** M76: a filter entry's field, and the control it asks for (only `@firstSeen`, `@lastSeen`). */
export function filterEntry(entry: PageFilterEntry): { field: string; control?: "date" | "calendar" } {
  if (typeof entry === "string") return { field: entry };
  const [field, control] = Object.entries(entry)[0];
  return { field, control };
}

/**
 * A type's list page (M31): in the menu under Pages, its columns, filters, search, sort and groups with totals. A
 * field's format comes from its kind. Anything left out has a default from the type's fields.
 */
/** Row 51: how wide a list's cards are (`layout: { cards: { size } }`). */
export const CARD_SIZES = ["small", "medium", "large"] as const;
export type CardSize = (typeof CARD_SIZES)[number];

export const ListPageSchema = z
  .object({
    list: z.string().regex(TYPE_NAME, TYPE_NAME_HINT),
    menu: z.union([PageMenu, z.literal(false)]).optional().describe("in the menu (default: the type's name); false: reached from the App only"),
    columns: z
      .array(
        z.union([
          PageField,
          z
            .object({
              field: PageField,
              label: z.string().trim().min(1).max(40).optional(),
              // M65; M76: set on the field
              control: retired(),
              // M33
              due: z
                .object({ days: z.number().int().min(0).max(60).default(3), unless: Conditions.optional() })
                .strict()
                .optional()
                .describe("a date field: a badge when it is past, today or within `days`, unless the data item is as `unless` says"),
            })
            .strict(),
        ]),
      )
      .min(1)
      .max(8)
      .optional()
      .describe("fields, or one step through a ref, a field of what it points at: merchant.email (also sort and group.by)"),
    // M65: lists and dates
    filters: z
      .array(PageFilterEntry)
      .max(6)
      .optional()
      .describe('fields to filter by (enum, yesno, ref, a list\'s values, a date\'s day or range), each by its control; { "@firstSeen": calendar }'),
    // M65; M76: a filter's choices come from its field
    sources: retired(),
    // M65; M76: set on the field
    controls: retired(),
    search: z.array(z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT)).min(1).max(10).optional().describe("fields the search box looks in; default the text fields"),
    sort: PageSort.optional(),
    group: z
      .object({
        by: PageField,
        period: z.enum(["month", "year"]).optional().describe("a date field's month or year"),
        // M33
        totals: z
          .array(
            z.union([
              z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT),
              z.object({ field: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT), label: z.string().trim().min(1).max(40).optional(), when: Conditions.optional() }).strict(),
            ]),
          )
          .max(4)
          .default([])
          .describe("number or money fields summed per group; `when` sums only those as it says: { field: amount, label: Unpaid, when: { status: due } }"),
      })
      .strict()
      .optional()
      .describe("rows in groups, with counts and totals"),
    removed: z.boolean().default(false).describe("a Removed tab: data items a complete save no longer had"),
    // M32
    actions: z.array(PageAction).max(4).default([]).describe("buttons above the list, each starting a manual or scheduled pipeline"),
    // M33
    moves: z.boolean().default(false).describe("each row's stage moves that are the user's as buttons on the row (Mark paid)"),
    // M45
    add: z
      .boolean()
      .default(false)
      .describe(
        "the user adds (the key and the form's fields) and deletes them by hand too, on a type pipelines write; never with a " +
          "complete data.save. A type of mine is always added by hand",
      ),
    // Row 51: the list as cards
    layout: z
      .union([z.enum(["table", "cards"]), z.object({ cards: z.object({ size: z.enum(CARD_SIZES).default("medium") }).strict() }).strict()])
      .optional()
      .describe(
        "how the list is drawn: table (the default), or cards: a card per data item, its first image or file column large across its top and the other columns under it; { cards: { size: small | medium | large } }: how wide (default medium)",
      ),
    // M33, as M29-T8's
    chart: z
      .object({
        history: AcronymSchema.describe("the collection, by its acronym, e.g. table_rows"),
        label: z.string().trim().min(1).max(40).optional(),
        stepped: z.boolean().default(false).describe("for prices"),
      })
      .strict()
      .optional()
      .describe("a data.history collection keyed by the data items' keys, drawn above the list: the five with the highest latest value"),
  })
  .strict()
  .describe("a type's list page");
export type ListPage = z.output<typeof ListPageSchema>;

/** An entity's own page (M31): its fields (in sections), and a data.history collection by its key as a chart. */
export const ViewPageSchema = z
  .object({
    view: z.string().regex(TYPE_NAME, TYPE_NAME_HINT),
    fields: z.array(PageField).min(1).max(40).optional().describe("or in `sections`"),
    sections: z
      .array(z.object({ title: z.string().trim().min(1).max(40), fields: z.array(PageField).min(1).max(40) }).strict())
      .min(1)
      .max(6)
      .optional(),
    history: z
      .object({
        collection: AcronymSchema.describe("the collection, by its acronym, e.g. bill_amounts"),
        label: z.string().trim().min(1).max(40).optional(),
        stepped: z.boolean().default(false),
      })
      .strict()
      .optional()
      .describe("a data.history collection by the data item's key, as a chart"),
    actions: z.array(EntityAction).max(6).default([]).describe("the data item's buttons"),
    // M55
    related: z
      .array(
        z
          .object({
            type: z.string().regex(TYPE_NAME, TYPE_NAME_HINT),
            by: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT).describe("their ref field pointing at this one"),
            label: z.string().trim().min(1).max(40).optional(),
            columns: z.array(z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT)).min(1).max(8).optional(),
            filters: z.array(z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT)).max(4).optional(),
            // M56: a button each
            add: z
              .union([
                z.boolean(),
                z
                  .array(
                    z
                      .object({
                        label: z.string().trim().min(1).max(30),
                        set: z.record(z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT), z.union([z.string().max(60), z.boolean()])).default({}),
                      })
                      .strict(),
                  )
                  .min(1)
                  .max(4),
              ])
              .default(false)
              .describe("true: an Add button, `by` set to this one; or a button each, its form with fields set: { label: Add secret, set: { kind: secret } }"),
            /** M56: a ref's groups: the entities of its type, the ones matching this entity when it matches by `by`. */
            group: z
              .string()
              .regex(ENTITY_FIELD, ENTITY_FIELD_HINT)
              .optional()
              .describe("rows in groups by an enum or a ref field, a group for each of its values, empty ones too, each with its own Add"),
          })
          .strict(),
      )
      .max(4)
      .optional()
      .describe("the data items pointing at this one, listed on its page"),
  })
  .strict()
  .describe("a data item's own page");
export type ViewPage = z.output<typeof ViewPageSchema>;

/**
 * The form on an entity's page (M32): which fields, in what order; default the fields of mine. M45: any field but the
 * key and the stage; what I set there stays over what pipelines write, until I reset it.
 */
export const FormPageSchema = z
  .object({
    form: z.string().regex(TYPE_NAME, TYPE_NAME_HINT),
    fields: z
      .array(z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT))
      .min(1)
      .max(40)
      .optional()
      .describe("which, in what order (default the fields of mine): any but the key and the stage"),
  })
  .strict()
  .describe("the form on a data item's page: what the user sets there stays over what pipelines write");
export type FormPage = z.output<typeof FormPageSchema>;

/**
 * What a report counts: `count: true` (the entities), `sum: <field>` (number or money), or `reached: <state>` (or any of
 * a list of states); of the ones `when` says.
 */
const ReportState = z.string().trim().min(1).max(40);
const ReportMeasure = {
  label: z.string().trim().min(1).max(30),
  count: z.literal(true).optional().describe("the data items"),
  sum: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT).optional().describe("a number or money field"),
  reached: z.union([ReportState, z.array(ReportState).min(1).max(10)]).optional().describe("the ones that reached this state (or any of these)"),
  when: Conditions.optional().describe("only the ones as it says"),
};

/**
 * A type's report: tiles of counts and sums over a period, trends over time and tables by a field, of the entities whose
 * `date` falls in the period. A tile's `of` shows it as a share of another tile; a table's columns are tiles, by group.
 */
export const ReportPageSchema = z
  .object({
    report: z.string().regex(TYPE_NAME, TYPE_NAME_HINT),
    menu: PageMenu.optional().describe('in the menu, after the App\'s lists; default "<type> report"'),
    date: PageField.default("@firstSeen").describe("what puts a data item in a period: a date field, or when it was first or last seen"),
    periods: z
      .array(z.number().int().min(1).max(3650))
      .min(1)
      .max(6)
      .default([30, 90, 365])
      .describe("the periods to pick from, in days, the first shown first; all time is always offered"),
    tiles: z
      .array(
        z
          .object({ ...ReportMeasure, of: z.string().trim().min(1).max(30).optional().describe("another tile's label: shown as a share of it") })
          .strict(),
      )
      .min(1)
      .max(8)
      .describe("counts and sums over the period, each one measure"),
    trends: z
      .array(z.object({ ...ReportMeasure, every: z.enum(["day", "week", "month"]).default("week") }).strict())
      .max(4)
      .default([])
      .describe("a line over the period, a point per day, week or month"),
    tables: z
      .array(
        z
          .object({
            by: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT),
            label: z.string().trim().min(1).max(40).optional(),
            bands: z.array(z.number()).min(1).max(8).optional().describe("a number field in bands, from their lower bounds: [80, 60, 40, 0]"),
            columns: z.array(z.string().trim().min(1).max(30)).min(1).max(6).describe("tiles' labels"),
          })
          .strict(),
      )
      .max(4)
      .default([])
      .describe("the tiles again, a row per value of a field (or per band of a number)"),
  })
  .strict()
  .describe("a type's report, a page of its own beside the list: of the data items whose `date` falls in the period");
export type ReportPage = z.output<typeof ReportPageSchema>;

export const AppPageSchema = z.union([ListPageSchema, ViewPageSchema, FormPageSchema, ReportPageSchema]);
export type AppPage = z.output<typeof AppPageSchema>;

/**
 * M66: another App's type this App reads, under a local name (`uses: { Bill: { from: { app: Bills, type: Bill },
 * fields: [...] } }`). `from` is as written in the file; which of the user's Apps fills it is chosen at install and
 * kept by id (an AppUse). Only the named fields are read, with the key, the title and the stage; never encrypted,
 * credential or file fields. Reads only: a change goes through the owner App's pipelines.
 */
export const AppUseSchema = z
  .object({
    from: z
      .object({
        app: AcronymSchema.describe("the App's acronym"),
        type: z.string().regex(TYPE_NAME, 'a type name, e.g. "bill"'),
      })
      .strict(),
    fields: z
      .array(z.string().regex(ENTITY_FIELD, 'a field name, e.g. "amount"'))
      .min(1, "at least one field")
      .max(60)
      .refine((fields) => new Set(fields).size === fields.length, "a field is named once")
      .describe("the only ones read, with its key, title and stage; never encrypted, credential or file fields"),
    help: z.string().trim().min(1).max(500).optional().describe("why it is used, shown where the user chooses which App fills it"),
    /** Chosen and no longer fitting still stops, as a mistake to fix. */
    optional: z
      .boolean()
      .optional()
      .describe("the App works without it: not chosen, data.read gives no items and the checklist doesn't wait for it"),
    // M66-T6: only a type where each is a field of mine fits.
    mine: z
      .array(z.string().regex(ENTITY_FIELD, 'a field name, e.g. "email"'))
      .min(1)
      .max(20)
      .optional()
      .describe("its fields that are the user's there (a person's email typed in Contacts), so they may be targets here"),
  })
  .strict()
  .superRefine((use, ctx) => {
    use.mine?.forEach((field, i) => {
      if (!use.fields.includes(field)) ctx.addIssue({ code: "custom", path: ["mine", i], message: `"${field}" isn't one of its fields (${use.fields.join(", ")})` });
    });
  });
export type AppUse = z.output<typeof AppUseSchema>;

/** M66: the field kinds a use can't read: what is sealed or kept as a file stays in its App. */
const UNUSABLE_KINDS: readonly FieldKind[] = ["credential", "file", "image"];

/**
 * M66: what keeps another App's type from filling a use: a declared field it lacks, or one that can't be read from
 * another App (encrypted, a credential, a file or an image). Empty: it fits. `identified` (a ref points at the use,
 * or a page lists its entities, see `identifiedUses`): its key and title must be among the fields too, since a ref
 * holds the key and shows the title.
 */
export function useProblems(use: Pick<AppUse, "fields" | "mine">, type: DataType, identified = false): string[] {
  const problems: string[] = [];
  for (const name of use.fields) {
    const field = Object.hasOwn(type.fields, name) ? type.fields[name] : undefined;
    if (!field) problems.push(`it has no field "${name}"`);
    else if (field.encrypted) problems.push(`${name} is encrypted`);
    else if (UNUSABLE_KINDS.includes(field.type)) problems.push(`${name} is a ${field.type}`);
    // M66-T6: one it targets is one I typed there.
    else if (use.mine?.includes(name) && !type.mine && !field.mine) problems.push(`${name} isn't a field of mine there (typed by me)`);
  }
  if (identified) {
    if (!use.fields.includes(type.key)) problems.push(`its key ${type.key} isn't among the fields read (a ref holds it)`);
    const title = type.titleField ?? type.key;
    if (title !== type.key && !use.fields.includes(title)) problems.push(`its title field ${title} isn't among the fields read (a ref shows it)`);
  }
  return problems;
}

/**
 * M66: the uses an App points at by a ref, or whose entities a page lists without naming their id and label: the
 * ones whose chosen type's key and title must be among the fields read.
 */
export function identifiedUses(app: { types: Record<string, DataType>; pages: AppPage[]; uses?: Record<string, AppUse> }): Set<string> {
  const uses = app.uses ?? {};
  const named = new Set<string>();
  for (const type of Object.values(app.types))
    for (const field of Object.values(type.fields)) if (isRefField(field) && field.to && Object.hasOwn(uses, field.to)) named.add(field.to);
  // M76: a select's source of a use (on a text field) that doesn't say what it holds and shows.
  for (const type of Object.values(app.types))
    for (const field of Object.values(type.fields)) {
      const source = isRefField(field) ? null : selectSourceOf(field);
      if (source?.from && Object.hasOwn(uses, source.from) && (!source.value || !source.display)) named.add(source.from);
    }
  return named;
}

/** M66: the chosen type as a use reads it: only the declared fields, its stages only when their field is one. */
export function narrowedType(type: DataType, use: Pick<AppUse, "fields">): DataType {
  return {
    ...type,
    fields: Object.fromEntries(use.fields.filter((f) => Object.hasOwn(type.fields, f)).map((f) => [f, type.fields[f]])),
    stages: type.stages && use.fields.includes(type.stages.field) ? type.stages : undefined,
  };
}

/**
 * M68-T3: a list's path through a ref field, one step: "merchant.email" is the email of the data item `merchant` points
 * at. `target`: what it points at, the App's own type, else the use's chosen type when `uses` gives it (the api's: a
 * use's fields are known once an App is chosen for it); null when neither is known. Null: not a path through a ref.
 */
export function throughRef(
  app: { types: Record<string, DataType> },
  type: DataType | undefined,
  path: string,
  uses: Record<string, DataType> = {},
): { ref: string; to: string; field: string; target: DataType | null } | null {
  const dot = path.indexOf(".");
  if (dot < 0 || !type) return null;
  const ref = path.slice(0, dot);
  const field = Object.hasOwn(type.fields, ref) ? type.fields[ref] : undefined;
  if (field?.type !== "ref" || !field.to) return null;
  const to = field.to;
  const target = Object.hasOwn(app.types, to) ? app.types[to] : Object.hasOwn(uses, to) ? uses[to] : null;
  return { ref, to, field: path.slice(dot + 1), target };
}

/** M68-T3: what a list can't show through a ref: what is sealed or kept as a file stays on its own page, a ref of a ref is one step too far. */
export const NOT_THROUGH_KINDS: readonly FieldKind[] = ["credential", "file", "image", "ref"];

/**
 * A path's part that would reach an object's prototype. Field names never are one (they start with a letter), so this
 * only guards the functions that write by path.
 */
function unsafeSegment(segment: string): boolean {
  return segment === "__proto__" || segment === "constructor" || segment === "prototype";
}

/** M66: only a use's declared fields of an entity, at their paths. */
export function declaredOnly(item: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const path of fields) {
    const value = entityValueAt(item, path);
    if (value === undefined) continue;
    const segments = path.split(".");
    if (segments.some(unsafeSegment)) continue;
    let current = out;
    for (const segment of segments.slice(0, -1)) {
      if (!current[segment] || typeof current[segment] !== "object") current[segment] = {};
      current = current[segment] as Record<string, unknown>;
    }
    current[segments.at(-1)!] = value;
  }
  return out;
}

const AppObjectSchema = z
  .object({
    title: titleSchema(60).describe("what people read; changed freely"),
    acronym: AcronymSchema.optional().describe("its key: how pipelines name it (app: <acronym>); never changed; proposed from the title when left out"),
    description: z.string().max(2000).optional(),
    // Row 54: one free text, so each App is in one group.
    category: z
      .string()
      .trim()
      .min(1, "a category is a word or a few; leave it out for none")
      .max(APP_CATEGORY_MAX)
      .optional()
      .describe("the group it is shown in on the Apps page, free text (Money, Home & life, DevOps); left out: under Other"),
    icon: z.enum(VIEW_ICONS).default("list"),
    types: z
      .record(z.string().regex(TYPE_NAME, 'a type name, e.g. "job" or "job_offer": snake_case').describe("Type"), DataTypeSchema)
      // M77-T3a: none is fine (left out: none): a small App, of a pipeline that keeps nothing (every pipeline is in an App).
      .refine((types) => Object.keys(types).length <= 20, "at most 20 types")
      .default({})
      .describe("what it keeps; a type means what the schema.org type of the same name does, with only the fields this App needs"),
    // M31
    pages: z.array(AppPageSchema).max(40).default([]).describe("a type without a list or view page gets one from its fields"),
    // M50
    needs: NeedsSchema.optional().describe("credentials and settings two or more of its pipelines share, by slot; each install fills its own"),
    // M66
    uses: z
      .record(z.string().regex(TYPE_NAME, 'a name, e.g. "bill": snake_case').describe("Name"), AppUseSchema)
      .refine((uses) => Object.keys(uses).length <= 10, "at most 10")
      .optional()
      .describe("another App's type this one reads, never writes, under a local name (data.read { type: <Name> }); the user chooses which App fills it"),
  })
  .strict()
  .superRefine((app, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
    // M66: a use's name is how the App's pipelines and pages call it: never one of its own types.
    for (const name of Object.keys(app.uses ?? {})) {
      if (Object.hasOwn(app.types, name)) issue(["uses", name], `"${name}" is a type of this App: give the use another name (e.g. ${app.uses![name].from.app}_${name})`);
    }
    checkPages(app, issue);
    checkFieldControls(app, issue);
  });
// M74-T2d: `title:`, as an App is written (`name:` was read as it until then).
export const AppDefinitionSchema = AppObjectSchema;
export type AppDefinition = z.output<typeof AppObjectSchema>;

/**
 * M74-T2c1: an App's acronym: as its text has it (a saved App's always does: Storm writes it in), else the one its
 * title proposes, as a new App gets.
 */
export function appAcronym(app: Pick<AppDefinition, "title" | "acronym">): string {
  return app.acronym ?? acronymFromTitle(app.title) ?? "app";
}

const FILTER_KINDS: readonly FieldKind[] = ["enum", "yesno", "ref"];
// M56: a ref is searched by what it points at's title.
const SEARCH_KINDS: readonly FieldKind[] = ["text", "longtext", "email", "url", "enum", "ref", "list"];
const TOTAL_KINDS: readonly FieldKind[] = ["number", "money"];
const PERIOD_KINDS: readonly FieldKind[] = ["date", "datetime"];
/** M65: a list page also filters by a list's values and a date's day or range. */
export const LIST_FILTER_KINDS: readonly FieldKind[] = [...FILTER_KINDS, "list", "date", "datetime"];
/** M65: what a column shows as chips. */
export const CHIP_KINDS: readonly FieldKind[] = ["list", "enum"];
/** M65: what a source counts the distinct values of. */
export const DISTINCT_KINDS: readonly FieldKind[] = ["text", "email", "number", "enum", "yesno", "list", "ref", "date", "datetime"];

/** Pages only on the App's types, and only on their fields, each used as its kind allows. */
function checkPages(
  app: { types: Record<string, DataType>; pages: AppPage[]; uses?: Record<string, AppUse> },
  issue: (path: (string | number)[], message: string) => void,
): void {
  // M55: a ref points at a type of this App; M66: or at a use, another App's type it reads.
  const uses = Object.keys(app.uses ?? {});
  for (const [typeName, type] of Object.entries(app.types)) {
    for (const [name, field] of Object.entries(type.fields)) {
      if (!isRefField(field) || !field.to) continue;
      if (uses.includes(field.to)) {
        if (field.match) issue(["types", typeName, "fields", name, "match"], `${field.to} is another App's type (a use): a ref to it can't match`);
        continue;
      }
      if (!Object.hasOwn(app.types, field.to)) {
        const or = uses.length > 0 ? `; uses: ${uses.join(", ")}` : "";
        issue(["types", typeName, "fields", name, "to"], `there is no type "${field.to}" (types: ${Object.keys(app.types).join(", ")}${or})`);
        continue;
      }
      // M56: a path of the entry's project: Path.project and Entry.project point at the same type.
      const by = field.match ? type.fields[field.match] : undefined;
      const theirs = field.match ? app.types[field.to].fields[field.match] : undefined;
      if (by?.type === "ref" && (theirs?.type !== "ref" || theirs.to !== by.to)) {
        issue(
          ["types", typeName, "fields", name, "match"],
          `${field.to}.${field.match} isn't a ref to ${by.to} as ${typeName}.${field.match} is`,
        );
      }
    }
  }
  // A field of mine required: only on a type added by hand (M47: a Monitor's address), where the form makes it;
  // pipelines write the others first, without it.
  for (const [typeName, type] of Object.entries(app.types)) {
    if (type.mine || addedByHand(app, typeName)) continue;
    for (const [name, field] of Object.entries(type.fields)) {
      if (field.mine && field.required) {
        issue(["types", typeName, "fields", name, "required"], "a field of mine can't be required unless its type is added by hand (add: true on its list): pipelines write the data item first");
      }
    }
  }
  const seen = new Set<string>();
  app.pages.forEach((page, i) => {
    const [kind, typeName] = pageKind(page);
    const at = ["pages", i];
    const type = Object.hasOwn(app.types, typeName) ? app.types[typeName] : undefined;
    if (!type) return issue([...at, kind], `there is no type "${typeName}"`);
    // The stage's field is added to the fields once the type is valid; until then (a problem elsewhere in it) it is
    // still an enum here, so a page using it isn't one more problem.
    const kindOf = (field: string) =>
      field.startsWith("@") ? "datetime" : field === type.stages?.field ? (type.fields[field]?.type ?? "enum") : type.fields[field]?.type;
    const field = (name: string, path: (string | number)[], kinds?: readonly FieldKind[], what?: string) => {
      const kind = kindOf(name);
      if (!kind) issue(path, `${typeName} has no field "${name}"`);
      else if (kinds && !kinds.includes(kind)) issue(path, `${what}: "${name}" is ${kind}`);
    };
    // M52: an encrypted field is never shown in a list nor used to find, sort or group one: only on its page and form.
    const shown = (name: string, path: (string | number)[], where: string) => {
      field(name, path);
      if (type.fields[name]?.encrypted) issue(path, `${typeName}.${name} is encrypted: it can't be ${where}`);
    };
    // M68-T3: a list's column, sort and groups may reach one step through a ref: to a field of the type it points at,
    // or a declared one of a use (its kind is the chosen App's, known only once one is chosen).
    const listed = (name: string, path: (string | number)[], where: string, kinds?: readonly FieldKind[], what?: string) => {
      const many = type.fields[name.split(".")[0]];
      if (name.includes(".") && many?.type === "list" && many.of === "ref")
        return issue(path, `${typeName}.${name.split(".")[0]} is a list of refs: a list reaches through a single ref`);
      const through = throughRef(app, type, name);
      if (!through) {
        field(name, path, kinds, what);
        if (type.fields[name]?.encrypted) issue(path, `${typeName}.${name} is encrypted: it can't be ${where}`);
        return;
      }
      const { to, field: theirs, target } = through;
      if (theirs.includes(".")) return issue(path, `"${name}" goes through more than one ref: a list reaches through one`);
      const use = app.uses && Object.hasOwn(app.uses, to) ? app.uses[to] : undefined;
      if (use) {
        if (!use.fields.includes(theirs)) issue(path, `${to} is a use: "${theirs}" isn't one of its fields (${use.fields.join(", ")})`);
        return;
      }
      // A ref to no type is said on the ref.
      if (!target) return;
      const f = Object.hasOwn(target.fields, theirs) ? target.fields[theirs] : undefined;
      if (!f) issue(path, `${to} has no field "${theirs}"`);
      else if (f.encrypted) issue(path, `${to}.${theirs} is encrypted: it can't be ${where}`);
      else if (NOT_THROUGH_KINDS.includes(f.type)) issue(path, `${to}.${theirs} is a ${f.type}: it can't be shown through a ref`);
      else if (kinds && !kinds.includes(f.type)) issue(path, `${what}: "${name}" is ${f.type}`);
    };
    const key = `${kind}:${typeName}`;
    if (seen.has(key)) issue(at, `${typeName} already has a ${kind} page`);
    seen.add(key);
    const labels = new Set<string>();
    const actions = "list" in page || "view" in page ? page.actions : [];
    actions.forEach((action, j) => {
      if (labels.has(action.label)) issue([...at, "actions", j, "label"], `"${action.label}" is used by an earlier button`);
      labels.add(action.label);
      const when = "when" in action ? (action as EntityActionDef).when : undefined;
      for (const name of Object.keys(when ?? {})) shown(name, [...at, "actions", j, "when", name], "a button's condition");
    });
    if ("report" in page) return checkReport(page, type, typeName, at, field, shown, issue);
    if ("form" in page) {
      for (const [j, name] of (page.fields ?? []).entries()) {
        field(name, [...at, "fields", j]);
        if (name === type.stages?.field) issue([...at, "fields", j], `${typeName}.${name} is its stage: it moves by its buttons, not on the form`);
        else if (name === type.key && !type.mine) issue([...at, "fields", j], `${typeName}.${name} is its key: it names the data item and stays`);
      }
      return;
    }
    if ("list" in page) {
      if (page.add && !type.mine) {
        const form = app.pages.find((p): p is FormPage => "form" in p && p.form === typeName);
        const fields = addFieldNames(type, form);
        const missing = Object.entries(type.fields).filter(([name, f]) => f.required && !f.auto && name !== type.stages?.field && !fields.includes(name));
        for (const [name] of missing) issue([...at, "add"], `${typeName}.${name} is required: put it on ${typeName}'s form to add one by hand`);
      }
      // M76: what a page said of controls is the field's now.
      if (page.sources !== undefined) issue([...at, "sources"], `no longer a page's: ${RETIRED_KEYS.sources}`);
      if (page.controls !== undefined) issue([...at, "controls"], `no longer a page's: ${RETIRED_KEYS.controls}`);
      page.columns?.forEach((c, j) => {
        if (typeof c === "string") return listed(c, [...at, "columns", j], "a column");
        if (c.control !== undefined) issue([...at, "columns", j, "control"], `no longer a page's: ${RETIRED_KEYS.column}`);
        listed(c.field, [...at, "columns", j], "a column", c.due ? PERIOD_KINDS : undefined, "a due badge is on a date field");
        for (const name of Object.keys(c.due?.unless ?? {})) field(name, [...at, "columns", j, "due", "unless", name]);
      });
      if (page.moves && !type.stages) issue([...at, "moves"], `${typeName} has no stages to move`);
      // M76: each field once, drawn by its own control; a text field is filtered when its control is a select.
      const filtered = new Set<string>();
      page.filters?.forEach((entry, j) => {
        const { field: name } = filterEntry(entry);
        const f = type.fields[name];
        if (f?.type === "text" && controlOf(f) === "select") shown(name, [...at, "filters", j], "a filter");
        else field(name, [...at, "filters", j], LIST_FILTER_KINDS, "a filter is an enum, a yes/no, a ref, a list, a date field or a text with a select");
        if (filtered.has(name)) issue([...at, "filters", j], `"${name}" is filtered already`);
        filtered.add(name);
      });
      page.search?.forEach((f, j) => {
        field(f, [...at, "search", j], SEARCH_KINDS, "search looks in text fields");
        // M65: a list of text (tags) too, as the default search does; not a list of anything else.
        const listed = type.fields[f];
        if (listed?.type === "list" && !isTextList(listed)) issue([...at, "search", j], `search looks in text fields: "${f}" is a list, not of text`);
        if (type.fields[f]?.encrypted) issue([...at, "search", j], `${typeName}.${f} is encrypted: it can't be searched`);
      });
      if (page.sort) listed(page.sort.replace(/^-/, ""), [...at, "sort"], "sorted by");
      if (page.group) {
        listed(page.group.by, [...at, "group", "by"], "grouped by");
        const period = [...at, "group", "period"];
        if (page.group.period && throughRef(app, type, page.group.by)) listed(page.group.by, period, "grouped by", PERIOD_KINDS, "a period groups a date field");
        else if (page.group.period) field(page.group.by, period, PERIOD_KINDS, "a period groups a date field");
        page.group.totals.forEach((t, j) => {
          field(typeof t === "string" ? t : t.field, [...at, "group", "totals", j], TOTAL_KINDS, "a total is a number or money field");
          if (typeof t !== "string") for (const name of Object.keys(t.when ?? {})) field(name, [...at, "group", "totals", j, "when", name]);
        });
      }
    } else if ("view" in page) {
      // M55: what points at this type, by one of its ref fields; its columns and filters as a list's.
      page.related?.forEach((related, j) => {
        const where = [...at, "related", j];
        const other = Object.hasOwn(app.types, related.type) ? app.types[related.type] : undefined;
        if (!other) return issue([...where, "type"], `there is no type "${related.type}"`);
        const by = other.fields[related.by];
        if (by?.type !== "ref" || by.to !== typeName) issue([...where, "by"], `${related.type}.${related.by} isn't a ref to ${typeName}`);
        related.columns?.forEach((c, k) => {
          if (!other.fields[c]) issue([...where, "columns", k], `${related.type} has no field "${c}"`);
          else if (other.fields[c].encrypted) issue([...where, "columns", k], `${related.type}.${c} is encrypted: it can't be a column`);
        });
        // M76-T4: as a list's filters, each drawn by its field's control.
        related.filters?.forEach((f, k) => {
          const field = other.fields[f];
          if (!field) issue([...where, "filters", k], `${related.type} has no field "${f}"`);
          else if (field.encrypted) issue([...where, "filters", k], `${related.type}.${f} is encrypted: it can't be a filter`);
          else if (!LIST_FILTER_KINDS.includes(field.type) && !(field.type === "text" && controlOf(field) === "select"))
            issue([...where, "filters", k], `a filter is an enum, a yes/no, a ref, a list, a date field or a text with a select: "${f}" is ${field.type}`);
          else if (related.filters!.indexOf(f) !== k) issue([...where, "filters", k], `"${f}" is filtered already`);
        });
        if (related.add && !addedByHand(app, related.type))
          issue([...where, "add"], `${related.type} isn't added by hand (a type of mine, or add: true on its list)`);
        if (Array.isArray(related.add)) {
          related.add.forEach((preset, k) => {
            for (const [name, value] of Object.entries(preset.set)) {
              const f = other.fields[name];
              const at2 = [...where, "add", k, "set", name];
              if (!f) issue(at2, `${related.type} has no field "${name}"`);
              else if (name === related.by) issue(at2, `${related.by} is set to this ${typeName} already`);
              else if (!fieldValue(f, value).ok)
                issue(at2, `${related.type}.${name} ${(fieldValue(f, value) as { problem: string }).problem}`);
            }
          });
        }
        if (related.group !== undefined) {
          const g = other.fields[related.group];
          if (!g) issue([...where, "group"], `${related.type} has no field "${related.group}"`);
          else if (g.type !== "enum" && g.type !== "ref")
            issue([...where, "group"], `a related list groups by an enum or a ref field: "${related.group}" is ${g.type}`);
          else if (related.group === related.by) issue([...where, "group"], `${related.by} is this ${typeName}: every row has it`);
          else if (g.type === "ref" && uses.some((u) => u === g.to))
            issue([...where, "group"], `${related.group} points at another App's type (${g.to}): a related list groups by a ref to this App's own types`);
        }
      });
      page.fields?.forEach((f, j) => field(f, [...at, "fields", j]));
      page.sections?.forEach((section, j) => section.fields.forEach((f, k) => field(f, [...at, "sections", j, "fields", k])));
      if (page.fields && page.sections) issue([...at, "sections"], "fields or sections, not both");
    }
  });
}

/** A page's kind and the type it is of. */
export function pageKind(page: AppPage): ["list" | "view" | "form" | "report", string] {
  if ("list" in page) return ["list", page.list];
  if ("view" in page) return ["view", page.view];
  if ("form" in page) return ["form", page.form];
  return ["report", page.report];
}

/**
 * M76: a select's source reads a type of this App or a use, as a page's source did (M65): on a ref its `to` (`from`
 * left out or the same), on a text field the type it names, whose field it holds (`value`, default its key).
 */
function checkFieldControls(
  app: { types: Record<string, DataType>; uses?: Record<string, AppUse> },
  issue: (path: (string | number)[], message: string) => void,
): void {
  for (const [typeName, type] of Object.entries(app.types))
    for (const [name, field] of Object.entries(type.fields)) {
      if (field.control === undefined || typeof field.control === "string") continue;
      const at = ["types", typeName, "fields", name, "control", "select"];
      const { from, value, ...rest } = field.control.select;
      if (isRefField(field)) {
        if (from !== undefined && from !== field.to) issue([...at, "from"], `a ref's choices are its own type's (${field.to}): leave from out`);
        if (value !== undefined) issue([...at, "value"], "a ref holds the data item it points at: value is for a text field");
        if (field.to) checkSource(app, { ...rest, from: field.to }, at, issue);
      } else if (from === undefined) issue(at, "a text field's select says the type its choices are of: from: <type>");
      // Read as a source whose items' id is the field it holds: reported as `value`, as it is written.
      else checkSource(app, { ...rest, from, ...(value ? { id: value } : {}) }, at, (path, message) => issue(path.map((p, i) => (i === at.length && p === "id" ? "value" : p)), message));
    }
}

/** A report's measures each count one thing, on the type's fields and states; its shares and columns name its tiles. */
/** M65: a page's source reads a type of this App, by fields it has, never an encrypted one. M66: or a use, by its fields. */
function checkSource(
  app: { types: Record<string, DataType>; uses?: Record<string, AppUse> },
  source: PageSource,
  at: (string | number)[],
  issue: (path: (string | number)[], message: string) => void,
): void {
  const type = Object.hasOwn(app.types, source.from) ? app.types[source.from] : undefined;
  const use = !type && app.uses && Object.hasOwn(app.uses, source.from) ? app.uses[source.from] : undefined;
  if (use) return checkUseSource(source, use, at, issue);
  if (!type) return issue([...at, "from"], `there is no type "${source.from}" in this App (a source reads its own types and its uses)`);
  const kindOf = (name: string): FieldKind | undefined => (name.startsWith("@") ? "datetime" : type.fields[name]?.type);
  const field = (name: string, path: (string | number)[], kinds?: readonly FieldKind[], what?: string) => {
    const kind = kindOf(name);
    if (!kind) return issue(path, `${source.from} has no field "${name}"`);
    if (type.fields[name]?.encrypted) return issue(path, `${source.from}.${name} is encrypted: a source can't read it`);
    if (kinds && !kinds.includes(kind)) issue(path, `${what}: "${name}" is ${kind}`);
  };
  if ("distinct" in source) {
    field(source.distinct, [...at, "distinct"], DISTINCT_KINDS, "a source counts the values of a text, number, enum, yes/no, list, ref or date field");
    if (source.by) field(source.distinct, [...at, "by"], PERIOD_KINDS, "by day is a date's or a time's");
    return;
  }
  source.where?.forEach((condition, j) => field(condition.field, [...at, "where", j, "field"]));
  if (source.sort) field(source.sort.replace(/^-/, ""), [...at, "sort"]);
  if (source.id) field(source.id, [...at, "id"]);
  if (source.display) field(source.display, [...at, "display"]);
}

/**
 * M66: a source of a use names only the fields the use declares (their kinds are the chosen type's, known only once
 * it is chosen: the api reads them as the chosen type's).
 */
function checkUseSource(source: PageSource, use: AppUse, at: (string | number)[], issue: (path: (string | number)[], message: string) => void): void {
  const field = (name: string, path: (string | number)[]) => {
    if (!name.startsWith("@") && !use.fields.includes(name))
      issue(path, `${source.from} is read only by the fields it declares: "${name}" isn't one (${use.fields.join(", ")})`);
  };
  if ("distinct" in source) return field(source.distinct, [...at, "distinct"]);
  source.where?.forEach((condition, j) => field(condition.field, [...at, "where", j, "field"]));
  if (source.sort) field(source.sort.replace(/^-/, ""), [...at, "sort"]);
  if (source.id) field(source.id, [...at, "id"]);
  if (source.display) field(source.display, [...at, "display"]);
}

function checkReport(
  page: ReportPage,
  type: DataType,
  typeName: string,
  at: (string | number)[],
  field: (name: string, path: (string | number)[], kinds?: readonly FieldKind[], what?: string) => void,
  shown: (name: string, path: (string | number)[], where: string) => void,
  issue: (path: (string | number)[], message: string) => void,
): void {
  field(page.date, [...at, "date"], PERIOD_KINDS, "a report's date is a date field");
  const measure = (m: { count?: true; sum?: string; reached?: string | string[]; when?: Record<string, unknown> }, path: (string | number)[]) => {
    const kinds = [m.count, m.sum, m.reached].filter((k) => k !== undefined).length;
    if (kinds !== 1) issue(path, "one of count: true, sum: <field> or reached: <state>");
    if (m.sum !== undefined) shown(m.sum, [...path, "sum"], "summed");
    if (m.sum !== undefined && type.fields[m.sum] && !TOTAL_KINDS.includes(type.fields[m.sum].type))
      issue([...path, "sum"], `a sum is of a number or money field: "${m.sum}" is ${type.fields[m.sum].type}`);
    if (m.reached !== undefined) {
      if (!type.stages) issue([...path, "reached"], `${typeName} has no stages`);
      else
        for (const state of [m.reached].flat())
          if (!type.stages.states.includes(state)) issue([...path, "reached"], `"${state}" is not one of ${typeName}'s states`);
    }
    for (const name of Object.keys(m.when ?? {})) shown(name, [...path, "when", name], "a report's condition");
  };
  const labels = page.tiles.map((t) => t.label);
  const money = (label: string) => {
    const sum = page.tiles.find((t) => t.label === label)?.sum;
    return sum !== undefined && type.fields[sum]?.type === "money";
  };
  page.tiles.forEach((tile, j) => {
    const path = [...at, "tiles", j];
    measure(tile, path);
    if (labels.indexOf(tile.label) !== j) issue([...path, "label"], `"${tile.label}" is used by an earlier tile`);
    if (tile.of === undefined) return;
    if (tile.of === tile.label || !labels.includes(tile.of)) issue([...path, "of"], `"${tile.of}" is not another tile (tiles: ${labels.join(", ")})`);
    else if (money(tile.label) || money(tile.of)) issue([...path, "of"], "a share is of counts or number sums, not money");
  });
  page.trends.forEach((trend, j) => measure(trend, [...at, "trends", j]));
  page.tables.forEach((table, j) => {
    const path = [...at, "tables", j];
    shown(table.by, [...path, "by"], "a report's rows");
    if (table.bands) field(table.by, [...path, "bands"], TOTAL_KINDS, "bands are of a number or money field");
    table.columns.forEach((column, k) => {
      if (!labels.includes(column)) issue([...path, "columns", k], `"${column}" is not a tile (tiles: ${labels.join(", ")})`);
    });
  });
}

/**
 * A saved App version's definition, from the YAML it was saved as: a version's JSON copy is jsonb, which reorders keys,
 * and the order of the fields is the order they were written in (columns, forms).
 */
export function readAppSource(source: string): AppDefinition {
  return AppDefinitionSchema.parse(parseYaml(source));
}

/** M45: are its entities added and deleted by hand? A type of mine's always; another's when its list says `add`. */
export function addedByHand(app: { types: Record<string, DataType>; pages: AppPage[] }, typeName: string): boolean {
  if (app.types[typeName]?.mine) return true;
  return app.pages.some((p) => "list" in p && p.list === typeName && p.add);
}

/** The fields on an entity's form: as its form page says, or the fields of mine; never the stage, nor a key that stays. */
export function formFieldNames(type: DataType, form: FormPage | undefined): string[] {
  const names = form?.fields ?? Object.keys(type.fields).filter((name) => isMineField(type, name) && !(type.mine && name === type.key));
  return names.filter((name) => name !== type.stages?.field);
}

/** M45: the fields of the form that adds one by hand: a type of mine's every field; another's key, then its form's. */
export function addFieldNames(type: DataType, form: FormPage | undefined): string[] {
  // M48: a key Storm makes isn't asked for.
  const key = autoKey(type) ? [] : [type.key];
  if (type.mine) return Object.keys(type.fields).filter((name) => name !== type.stages?.field && !(autoKey(type) && name === type.key));
  return [...key, ...formFieldNames(type, form).filter((name) => name !== type.key)];
}

/** A field set on a form: one marked mine, or any of a type of mine, never the stage (moved by its buttons). */
export function isMineField(type: DataType, name: string): boolean {
  if (type.stages?.field === name) return false;
  return type.mine ? name in type.fields : type.fields[name]?.mine === true;
}

/** A field's value by dotted path; undefined when missing. */
export function entityValueAt(value: Record<string, unknown>, path: string): unknown {
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Sets a field's value by dotted path, with what holds it. */
export function setAt(value: Record<string, unknown>, path: string, next: unknown): void {
  const segments = path.split(".");
  if (segments.some(unsafeSegment)) throw new Error(`"${path}" isn't a field's path`);
  let current = value;
  for (const segment of segments.slice(0, -1)) {
    const inner = current[segment];
    if (inner === null || typeof inner !== "object" || Array.isArray(inner)) current[segment] = {};
    current = current[segment] as Record<string, unknown>;
  }
  current[segments[segments.length - 1]] = next;
}

/** Removes a field's value by dotted path. */
export function deleteAt(value: Record<string, unknown>, path: string): void {
  const segments = path.split(".");
  const parent = entityValueAt(value, segments.slice(0, -1).join("."));
  if (segments.length === 1) delete value[path];
  else if (parent && typeof parent === "object" && !Array.isArray(parent)) delete (parent as Record<string, unknown>)[segments.at(-1)!];
}

const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** A value as the field's kind, or why it isn't one. Text that holds a number or a date is read as one. */
export function fieldValue(field: EntityField, value: unknown): { ok: true; value: unknown } | { ok: false; problem: string } {
  // M52: a sealed value goes only into an encrypted field, as it is (data.save seals it for its entity).
  if (holdsSealed(value))
    return field.encrypted && isSealed(value)
      ? { ok: true, value }
      : { ok: false, problem: "is an encrypted value: only an encrypted field keeps it" };
  const text = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
  switch (field.type) {
    case "text":
    case "longtext": {
      if (text === null) return { ok: false, problem: "isn't text" };
      const max = field.type === "text" ? 1000 : 50_000;
      // M52: a secret cut short would be a wrong one: said, never cut.
      if (field.encrypted && text.length > max) return { ok: false, problem: `is longer than ${max} characters${field.type === "text" ? " (a longtext takes more)" : ""}` };
      return { ok: true, value: text.slice(0, max) };
    }
    case "number":
    case "money": {
      const number = typeof value === "number" ? value : text !== null && text !== "" ? Number(text.replace(/[\s,](?=\d{3}\b)/g, "")) : NaN;
      return Number.isFinite(number) ? { ok: true, value: number } : { ok: false, problem: "isn't a number" };
    }
    case "date":
    case "datetime": {
      if (text === null || text === "" || !/^\d{4}-\d{2}-\d{2}/.test(text)) return { ok: false, problem: "isn't a date (2026-11-03)" };
      const date = new Date(text);
      if (Number.isNaN(date.getTime())) return { ok: false, problem: "isn't a date (2026-11-03)" };
      return { ok: true, value: field.type === "date" ? text.slice(0, 10) : date.toISOString() };
    }
    case "url": {
      const link = safeLink(text);
      return link ? { ok: true, value: link } : { ok: false, problem: "isn't an http(s) address" };
    }
    case "email":
      return text !== null && EMAIL.test(text) ? { ok: true, value: text.toLowerCase() } : { ok: false, problem: "isn't an email address" };
    case "yesno":
      if (typeof value === "boolean") return { ok: true, value };
      if (text !== null && /^(true|yes|1)$/i.test(text)) return { ok: true, value: true };
      if (text !== null && /^(false|no|0)$/i.test(text)) return { ok: true, value: false };
      return { ok: false, problem: "isn't yes or no" };
    case "enum":
      return text !== null && field.values?.includes(text)
        ? { ok: true, value: text }
        : { ok: false, problem: `isn't one of ${field.values?.join(", ")}` };
    case "list": {
      if (field.of === "text") {
        const texts = cleanTextList(field, value);
        if (!texts) return { ok: false, problem: "isn't a list of text" };
        // M76: a list of fixed values (several picked): only those, as an enum's.
        const other = field.values ? texts.find((t) => !field.values!.includes(t)) : undefined;
        return other === undefined ? { ok: true, value: texts } : { ok: false, problem: `has "${other}", not one of ${field.values!.join(", ")}` };
      }
      if (!Array.isArray(value)) return { ok: false, problem: "isn't a list" };
      if (field.of !== "ref") return { ok: true, value: value.slice(0, LIST_MAX) };
      // M56: keys of entities of its type (the api checks that they are), each once, in the order given.
      const keys = value.map((v) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : ""));
      if (keys.some((k) => k === "")) return { ok: false, problem: "isn't a list of ones to point at" };
      return { ok: true, value: [...new Set(keys)].slice(0, 200) };
    }
    // M57: one of the user's credentials, by id (the api checks that it is theirs and allowed on its host).
    case "credential":
      return text !== null && UUID.test(text)
        ? { ok: true, value: text.toLowerCase() }
        : { ok: false, problem: "isn't one of your credentials" };
    // M55: the key of an entity of its type (the api checks that it is one).
    case "ref":
      return text !== null && text !== "" ? { ok: true, value: text.slice(0, 1000) } : { ok: false, problem: "isn't one to point at" };
    case "file":
    case "image": {
      // The api swaps the id for the stored file's reference, once it knows the file is this field's.
      const id = fileRefId(value);
      return id ? { ok: true, value: { id } } : { ok: false, problem: "isn't an uploaded file" };
    }
  }
}

const LINES = /\r?\n/;

/**
 * What the user typed on a form (M32), checked: only `allowed` fields, each as its kind; null or "" clears one, a
 * required one can't be cleared. Problems are said per field, and then nothing is saved.
 */
export function checkFormValues(
  type: DataType,
  allowed: readonly string[],
  values: Record<string, unknown>,
): { values: Record<string, unknown>; problems: { field: string; message: string }[] } {
  const checked: Record<string, unknown> = {};
  const problems: { field: string; message: string }[] = [];
  for (const [name, raw] of Object.entries(values)) {
    const field = allowed.includes(name) ? type.fields[name] : undefined;
    if (!field) {
      problems.push({ field: name, message: "isn't on this form" });
      continue;
    }
    if (raw === null || raw === undefined || raw === "") {
      if (field.required) problems.push({ field: name, message: "is required" });
      else checked[name] = null;
      continue;
    }
    const value = fieldValue(field, field.type === "list" && typeof raw === "string" ? raw.split(LINES).map((v) => v.trim()).filter(Boolean) : raw);
    if (!value.ok) problems.push({ field: name, message: value.problem });
    // M65: a list of text left with nothing once cleaned (blank lines) is cleared.
    else if (Array.isArray(value.value) && value.value.length === 0 && isTextList(field)) {
      if (field.required) problems.push({ field: name, message: "is required" });
      else checked[name] = null;
    } else checked[name] = value.value;
  }
  return { values: checked, problems };
}

export interface CheckedEntity {
  /** The item with its fields as their kinds; fields the type doesn't name kept as they came (raw, M34-T4). */
  value: Record<string, unknown>;
  key: string | null;
  /** "salary isn't a number": the field is left out. */
  problems: string[];
  /** A required field (or the key) is missing or wrong: the entity isn't saved. */
  rejected: boolean;
}

/** An item a pipeline wrote, checked against its type, as a new entity: nothing saved to keep (`nextValue`). */
export function checkEntity(type: DataType, item: Record<string, unknown>): CheckedEntity {
  const { value, key, problems, rejected } = nextValue(type, item, null);
  return { value, key, problems, rejected };
}

/**
 * M74-T4b2: the keys an item gives a field under, in another shape: at the level where the field's path isn't there,
 * the keys whose acronym is its part (`dueDate` for `due_date`, `issuer.legalName` for `issuer.legal_name`). Only to
 * say so: data.save matches an item's keys to the fields exactly, never by a guess; a key of another shape is mapped
 * before the save (data.mapTo). None when the item gives the field, or nothing like it.
 */
export function givenAs(item: Record<string, unknown>, path: string): string[] {
  let current: unknown = item;
  const done: string[] = [];
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return [];
    const level = current as Record<string, unknown>;
    if (!Object.hasOwn(level, segment)) {
      return Object.keys(level)
        .filter((key) => keyAcronym(key) === segment)
        .map((key) => [...done, key].join("."));
    }
    done.push(segment);
    current = level[segment];
  }
  return [];
}

/** Kinds whose values are text: "" is one of them, and clears the field. For any other kind it isn't one. */
function holdsText(field: EntityField): boolean {
  return field.type === "text" || field.type === "longtext" || isTextList(field);
}

/**
 * M72-T7e: what pipelines wrote to an entity, as an item a pipeline writes makes it, the same for every kind of value:
 * each field the type defines is the item's value when it gives one the field takes; `null` clears it, and so does
 * `""` for text; otherwise (not given, `""` for another kind, a value of another kind) it stays as it was (`stored`;
 * null for a new entity). A required field is never cleared: an entity without it isn't saved, nor one without its
 * key. What the type doesn't define is the item's, as it came. The fields of mine are never taken from it. `sent`:
 * the fields whose value is the item's, for the caller to attach a file or seal; a kept one already is.
 */
export function nextValue(
  type: DataType,
  item: Record<string, unknown>,
  stored: Record<string, unknown> | null,
  /** The user's values: a required field they set needn't be written by pipelines too (M48). */
  mine: Record<string, unknown> = {},
): CheckedEntity & { sent: string[] } {
  const value = structuredClone(item);
  const problems: string[] = [];
  const said = new Set<string>();
  const sent: string[] = [];
  for (const [name, field] of Object.entries(type.fields)) {
    const raw = entityValueAt(value, name);
    if (field.mine) {
      if (raw !== undefined) problems.push(`${name} is mine: a pipeline can't set it`);
      deleteAt(value, name);
      continue;
    }
    if ((raw === undefined || raw === null || raw === "") && name === type.key && field.auto) {
      // M48: a new entity's key, made here (a task from a message).
      setAt(value, name, newKey());
      sent.push(name);
      continue;
    }
    const kept = stored ? entityValueAt(stored, name) : undefined;
    const keep = () => (kept === undefined ? deleteAt(value, name) : setAt(value, name, structuredClone(kept)));
    if (raw === null || (raw === "" && holdsText(field))) {
      if (field.required || name === type.key) keep();
      else deleteAt(value, name);
      continue;
    }
    if (raw === undefined || raw === "") {
      // M74-T4b2: given under a key of another shape, it isn't taken; said, so it is mapped before the save.
      const others = givenAs(item, name);
      if (others.length > 0) {
        problems.push(`${name} isn't given: the item has ${others.map((k) => `"${k}"`).join(" and ")}; map it to ${name} before the save (data.mapTo)`);
        said.add(name);
      }
      keep();
      continue;
    }
    const checked = fieldValue(field, raw);
    if (checked.ok) {
      setAt(value, name, checked.value);
      sent.push(name);
    } else {
      problems.push(`${name} ${checked.problem}`);
      said.add(name);
      keep();
    }
  }
  // Required as the entity will be: a field its other fields leave out (when, M56) isn't required then.
  const whole = entityItem(value, mine);
  let rejected = false;
  for (const [name, field] of Object.entries(type.fields)) {
    if (field.mine || !((field.required && fieldApplies(field, whole)) || name === type.key)) continue;
    const now = entityValueAt(whole, name);
    if (now === undefined || now === null || now === "") {
      if (!said.has(name)) problems.push(`${name} is missing`);
      rejected = true;
    }
  }
  // M52: a sealed value under a field the type doesn't name isn't kept.
  for (const name of Object.keys(value)) {
    // M71: what Storm says of an entity (data.read's "@stages") is never saved as one of its fields.
    if (name.startsWith("@")) {
      delete value[name];
      continue;
    }
    if (!(name in type.fields) && !Object.keys(type.fields).some((f) => f.startsWith(`${name}.`)) && holdsSealed(value[name])) {
      delete value[name];
      problems.push(`${name} is an encrypted value: only an encrypted field keeps it`);
    }
  }
  const keyValue = entityValueAt(value, type.key);
  const key = typeof keyValue === "string" ? keyValue : typeof keyValue === "number" ? String(keyValue) : null;
  return { value, key: rejected ? null : key, problems, rejected: rejected || key === null, sent };
}

/** The key an item a pipeline writes gives, as its type reads it; null without one (or one Storm makes, M48). */
export function keyOf(type: DataType, item: Record<string, unknown>): string | null {
  const field = type.fields[type.key];
  const raw = entityValueAt(item, type.key);
  if (!field || raw === undefined || raw === null || raw === "") return null;
  const checked = fieldValue(field, raw);
  if (!checked.ok) return null;
  return typeof checked.value === "string" ? checked.value : typeof checked.value === "number" ? String(checked.value) : null;
}

/** An entity as pipelines and pages see it: what pipelines wrote, with the fields of mine over it. */
export function entityItem(value: unknown, mine: unknown, stage?: { field: string; value: string | null }): Record<string, unknown> {
  const item = structuredClone((value ?? {}) as Record<string, unknown>);
  if (stage) item[stage.field] = stage.value;
  for (const [name, field] of Object.entries((mine ?? {}) as Record<string, unknown>)) {
    const segments = name.split(".");
    let current: Record<string, unknown> = item;
    for (const segment of segments.slice(0, -1)) {
      if (!current[segment] || typeof current[segment] !== "object") current[segment] = {};
      current = current[segment] as Record<string, unknown>;
    }
    current[segments.at(-1)!] = field;
  }
  return item;
}

// --- the api (M30) ---

/** One of an App's pipelines, and whether it being off matters. */
export interface AppPipelineView {
  pipelineId: string;
  name: string;
  enabled: boolean;
  /** Runs only while on (a schedule, an event, a command, a webhook); false: started by hand or by a button, on or off. */
  runsOnItsOwn: boolean;
  /** Its Telegram command (without the slash), which answers only while it is on. */
  command: string | null;
}

export interface AppSummaryView {
  appId: string;
  name: string;
  /** M74-T2c1: how its pipelines name it (`app:`); never changes. */
  acronym: string;
  icon: (typeof VIEW_ICONS)[number];
  /** Row 54: the group it is shown in on the Apps page, as its App has it; null: none (and Storm's own). */
  category: string | null;
  version: number | null;
  types: { name: string; entities: number }[];
  pipelines: AppPipelineView[];
  /** M40: the example it was installed from, if any: the gallery says it is installed. */
  example: string | null;
  /** M77-T2b: which of Storm's own Apps it is (it opens its own page, has no text and no version); null: the user's. */
  system: SystemAppKey | null;
}

export interface AppVersionSummaryView {
  version: number;
  changeSummary: string | null;
  dateCreated: string;
}

/** M39-T2: the pipelines an App version's buttons run (`run:` of its pages' actions), by id: resolved when it is saved, or when they are. */
export interface AppRefs {
  pipelines: Record<string, string>;
}

/** M66: one of the user's Apps' types, as what fills a use. */
export interface AppUseSourceView {
  appId: string;
  /** The App's name now. */
  app: string;
  type: string;
  /** M74-T4c: the type's title, what people read; `type` is its acronym. */
  typeTitle: string;
}

/** M66: a use of another App's type, and which of the user's Apps fills it. */
/** M66: one of a ref's choices through a use: the chosen App's entity, by its key (what is saved) and title. */
export interface AppUseChoiceView {
  value: string;
  label: string;
}

export interface AppUseView {
  /** Its local name in the App. */
  name: string;
  use: AppUse;
  /** M74-T4c: the type its `from` names, by its title (in the user's App of that acronym; else made from the acronym). */
  fromTitle: string;
  /** What fills it; null: not chosen yet (its pipelines can't read it). */
  source: AppUseSourceView | null;
  /** Why what fills it no longer fits (a field removed or encrypted since); empty: it fits. */
  problems: string[];
  /** The user's other Apps' types that fit it: the one `from` names first. */
  fits: AppUseSourceView[];
}

/** M66: `{ Bill: { appId, type } }` fills a use; null clears it. */
export const AppUsesRequestSchema = z.record(
  z.string().regex(TYPE_NAME, TYPE_NAME_HINT),
  z.object({ appId: z.uuid(), type: z.string().regex(TYPE_NAME, TYPE_NAME_HINT) }).strict().nullable(),
);
export type AppUsesRequest = z.infer<typeof AppUsesRequestSchema>;

/**
 * M66-T4: another App's use of one of this App's types: which App, its name for it, the type, the fields it reads;
 * in a draft's check, why the draft would no longer fit it.
 */
export interface AppUsedByView {
  appId: string;
  app: string;
  use: string;
  type: string;
  /** M74-T4c: the type's title, what people read; `type` is its acronym. */
  typeTitle: string;
  fields: string[];
  problems?: string[];
}

/** M72-T7e: a paused App: since when, and its runs that aren't over (queued, running, waiting for you; dry runs too). */
export interface AppPausedView {
  since: string;
  runs: { runId: string; pipelineId: string; pipeline: string; status: string; dryRun: boolean; startedAt: string }[];
}

export const PauseAppRequestSchema = z.object({ paused: z.boolean() }).strict();
export type PauseAppRequest = z.infer<typeof PauseAppRequestSchema>;

/**
 * M72-T7e: what the user does to a paused App's data, never to the App: a field's values deleted (both what pipelines
 * wrote and what the user set), a type's items deleted, its stage data deleted, or its items in one stage (or none of
 * their own: null) moved to another.
 */
export const DataActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("deleteField"), type: z.string().min(1).max(100), field: z.string().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("deleteItems"), type: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal("deleteStages"), type: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal("moveStage"), type: z.string().min(1).max(100), from: z.string().min(1).max(100).nullable(), to: z.string().min(1).max(100) }).strict(),
  z.object({ kind: z.literal("copyField"), type: z.string().min(1).max(100), from: z.string().min(1).max(200), to: z.string().min(1).max(200) }).strict(),
]);
export type DataAction = z.infer<typeof DataActionSchema>;

const DataActionCountsSchema = z
  .object({ items: z.number().int().min(0), values: z.number().int().min(0), files: z.number().int().min(0), skipped: z.number().int().min(0) })
  .strict();
/** How many items it changes (or deletes), values it deletes (or copies), files that go with them (or are copied), items a copy skips. */
export type DataActionCounts = z.infer<typeof DataActionCountsSchema>;

export const PreviewDataActionSchema = z.object({ action: DataActionSchema }).strict();
export type PreviewDataActionRequest = z.infer<typeof PreviewDataActionSchema>;

/** A data action as the user said yes to it: done only if what it would do is still that. */
export const RunDataActionSchema = z.object({ action: DataActionSchema, expect: DataActionCountsSchema }).strict();
export type RunDataActionRequest = z.infer<typeof RunDataActionSchema>;

/** What a data action would do, nothing changed: refused while `refusals` has any. */
export interface DataActionPreview {
  /** What it is about: "Bill.period", "Bill", "Bill stages", "Job: new → applied". */
  target: string;
  counts: DataActionCounts;
  /** Why it can't be done now: not paused, runs not over, a use of what it deletes. */
  refusals: AppIssue[];
  /** The App's pipelines whose text names the field: a use the check can't follow (data.map, an LLM's fields). */
  mentions: string[];
  /** A copy: the items it skips, and why (the first 100 by key; `counts.skipped` has them all). */
  skipped: { key: string; reason: string }[];
  /** A copy: the space its copies of files take, in bytes. */
  bytes: number;
}

/** One line of the App's history of data actions: never a value. */
export interface AppDataActionView {
  kind: DataAction["kind"];
  target: string;
  counts: DataActionCounts;
  dateCreated: string;
}

export interface AppDetailView extends AppSummaryView {
  /** M72-T7e: null while it runs. */
  paused: AppPausedView | null;
  /** M72-T7e: its data actions, newest first. */
  dataActions: AppDataActionView[];
  definition: AppDefinition;
  /** M66-T4: the other Apps that read its types (`uses:`, this App chosen for them). */
  usedBy: AppUsedByView[];
  /** The definition as YAML, for the editor. */
  source: string;
  versions: AppVersionSummaryView[];
}

export const SaveAppRequestSchema = z
  .object({
    source: z.string().min(1).max(200_000),
    /** M72-T10: the pipelines its buttons run, as chosen in a selector, by the name in the text (null: none). */
    bindings: z.object({ pipelines: z.record(z.string().min(1).max(200), z.uuid().nullable()).optional() }).strict().optional(),
  })
  .strict();
export type SaveAppRequest = z.infer<typeof SaveAppRequestSchema>;

export interface AppIssue {
  path: string;
  message: string;
  /** M35: its line in the App's YAML, when it is in it. */
  line?: number;
}

/** A save that would break one of its pipelines, naming each one and why; or that its data doesn't allow (M72-T7e): refused. */
export interface AppSaveRefusal {
  message: string;
  errors: AppIssue[];
  pipelines?: { pipelineId: string; name: string; errors: AppIssue[] }[];
}

export interface EntityView {
  key: string;
  value: Record<string, unknown>;
  mine: Record<string, unknown>;
  firstSeenAt: string;
  lastSeenAt: string;
  removedAt: string | null;
}

export const EntityQuerySchema = z
  .object({
    removed: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    offset: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
export type EntityQuery = z.output<typeof EntityQuerySchema>;

export interface EntityListView {
  app: string;
  type: string;
  dataType: DataType;
  entities: EntityView[];
  total: number;
}

/**
 * M34-T4: fields the entities of a type have (from their sources) that the type doesn't name: a draft field each,
 * from the values seen, to add to the type.
 */
export interface AppDriftView {
  type: string;
  field: string;
  /** How many entities have it. */
  count: number;
  /** The kind its values have, as a draft type reads them. */
  suggested: EntityField;
  examples: string[];
}

export const AddFieldRequestSchema = z.object({ type: z.string().regex(TYPE_NAME, TYPE_NAME_HINT), field: z.string().regex(ENTITY_FIELD, ENTITY_FIELD_HINT) }).strict();
export type AddFieldRequest = z.infer<typeof AddFieldRequestSchema>;

/** M30-T7: a draft type from a run's step output. */
export const DraftTypeRequestSchema = z
  .object({ runId: z.uuid(), stepKey: z.string().min(1).max(100), field: z.string().min(1).max(100).optional() })
  .strict();
export type DraftTypeRequest = z.infer<typeof DraftTypeRequestSchema>;

export interface DraftTypeView {
  /** The draft as YAML, to put under `types:`. */
  source: string;
  type: DataType;
  /** How many items it was drafted from. */
  samples: number;
  /** M35-T4: a few of each field's values, as they came. */
  examples?: Record<string, string[]>;
  /** M75-T5: where each field's value is in an item, as data.mapTo's `fields` say it; a field no path says isn't in it. */
  paths?: Record<string, string>;
}

/**
 * M35-T4: a type drafted from a pasted sample: a list of items, an object holding one (an API's `{ results: [...] }`),
 * or a single item.
 */
export const DraftTypeSampleRequestSchema = z.object({ sample: z.unknown() }).strict();
export type DraftTypeSampleRequest = z.infer<typeof DraftTypeSampleRequestSchema>;
