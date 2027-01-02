import { AcronymSchema, CONDITION_OPS, CRED_VALUE, defaultTimeZone, isTimeZone, PipelineRefSchema, TYPE_NAME, type TargetKind } from "@realentity/storm-shared";
import jsonata from "jsonata";
import { z } from "zod";
import { RecipeAcronymSchema } from "./recipe";

/** M84-T2 (G11): statuses that always fail an http.fetch: the credential's (401, 403, 407) and the rate limit's (429). */
export const NEVER_AN_ANSWER: readonly number[] = [401, 403, 407, 429];

/** data.map's expression parses (M29): a mistake shows when the pipeline is saved, not on its first run. */
export function isJsonata(expression: string): boolean {
  try {
    jsonata(expression);
    return true;
  } catch {
    return false;
  }
}

/**
 * One step type in the catalog (docs/design.md §2.3). The builder may only use catalog steps, and new capabilities are
 * added by writing a new step, never by the LLM. Implementations live in the worker; this is the shared metadata.
 */
export interface StepDefinition {
  type: string;
  description: string;
  /** Sends, submits or uploads something outside the system: always behind a gate.act, never retried automatically. */
  sideEffect: boolean;
  /** Input fields that name an external target, checked by the policy layer (docs/design.md §2.2). Side-effect steps only. */
  targets?: Record<string, TargetKind>;
  /**
   * May receive {{cred:name}} references (browser steps); a list: only in those input fields (http.fetch's headers and
   * query, M29). Everything else, the LLM steps above all, may not.
   */
  acceptsCredentials?: boolean | readonly string[];
  /**
   * M52: input fields that may hold an encrypted field's value (a handle), as text the worker opens as it sends it
   * (http.request's headers, query and body). Every other step gets *** instead.
   */
  acceptsSealed?: readonly string[];
  /** M52: input fields that keep a handle as it is, sealed (data.save's items, into an App's encrypted field). */
  keepsSealed?: readonly string[];
  /** Usable in a multi-user product: no stored site passwords, no restricted scopes. */
  saasSafe: boolean;
  /**
   * M77-T4: inputs it had and has no more, each with what to write instead: a text that still gives one is refused with
   * that, rather than as an unknown parameter.
   */
  retired?: Readonly<Record<string, string>>;
  /**
   * Drives the headed browser: runs containing it are serialized (one virtual display, docs/design.md §6). "input": only when
   * the step's `headed` parameter is true.
   */
  headed?: boolean | "input";
  /**
   * Calls the LLM, so the monthly budget applies (docs/design.md §5, M19-T1): once it is reached, a non-essential run stops
   * before this step. browser.extract isn't one: only its fallback calls the LLM, and that checks the budget itself.
   */
  llm?: boolean;
  /** Its output may contain text an LLM wrote: a side-effect target can never come from it (docs/design.md §2.2). */
  llmOutput?: boolean;
  /** Output fields of an llmOutput step that come from the page, not the LLM (a form's address): they may be targets. */
  pageFields?: string[];
  /**
   * Inputs not required but nearly always given (http.fetch's `url`, one of `url` or `urls`): shown on its card with
   * the required ones, not under More.
   */
  primary?: string[];
  /**
   * The output field that is the user's text once approved (docs/design.md §8): when a side-effect payload field is
   * exactly {{thisStep.<field>}}, its approved value becomes a few-shot example for this step type.
   */
  learns?: string;
  /**
   * Input fields that are addresses the step reads from (http.fetch, M13): a literal one must be on the pipeline's
   * `policy.allowedDomains`, and at run time every one is checked against it.
   */
  reads?: string[];
  /**
   * M47: the input field that is the address a check connects to (http.check's url, net.check's host): written in the
   * pipeline, or a field of mine of an App entity (the user typed it); only the latter may be a private address.
   */
  checks?: string;
  /**
   * The input fields that are a JSONata expression a check judges the page by (http.check's match): written in the
   * pipeline (then it must parse), or exactly a field of mine, as the address. One from an email, a webhook or another
   * step could probe a page of yours bit by bit, since the answer says whether it matched.
   */
  ownExpression?: string[];
  /**
   * M59-T6: the input field that is an address to read, which may be a field of mine of an App entity (a Feed's url the
   * user typed, as `checks`): then its host is read though not in allowedDomains, at a public address only.
   */
  ownAddress?: string;
  /** M67-T7: what has to be set up before it can run (an email account, Google Calendar, Telegram): an App's checklist. */
  setup?: "email" | "google-calendar" | "telegram";
  input: z.ZodObject;
  output: z.ZodObject;
}

/**
 * Step types there are no more, each with what to write instead: a pipeline that still names one is refused with that,
 * rather than as an unknown type.
 */
export const RETIRED_STEP_TYPES: Readonly<Record<string, string>> = {
  // A nudge is a draft with its own instruction.
  "email.draftFollowUp":
    "a follow-up is email.draftReply with an instruction asking for one (message: {{item.message}}, instruction: " +
    "A short, friendly nudge in two or three sentences.)",
  // M78: a shop's page is a page's data; choosing the offer is the pipeline's.
  "shop.product":
    "read the page with page.data (types: [Product, ProductGroup]), choose the offer from its data with data.map " +
    "(the Prices App's offered and chosen steps), and read a page without data with llm.extract on its text",
};

export class StepCatalog {
  private readonly steps = new Map<string, StepDefinition>();

  constructor(definitions: Iterable<StepDefinition> = []) {
    for (const definition of definitions) this.register(definition);
  }

  register(definition: StepDefinition): this {
    if (this.steps.has(definition.type)) throw new Error(`Step type ${definition.type} is already registered`);
    if (definition.targets && !definition.sideEffect) throw new Error(`${definition.type}: only side-effect steps have targets`);
    for (const field of Object.keys(definition.targets ?? {})) {
      if (!(field in definition.input.shape)) throw new Error(`${definition.type}: target "${field}" is not an input field`);
    }
    if (definition.learns && !(definition.learns in definition.output.shape)) {
      throw new Error(`${definition.type}: learns "${definition.learns}" is not an output field`);
    }
    this.steps.set(definition.type, definition);
    return this;
  }

  get(type: string): StepDefinition | undefined {
    return this.steps.get(type);
  }

  list(): StepDefinition[] {
    return [...this.steps.values()];
  }

  /** A copy with extra steps (tests, later milestones). */
  with(...definitions: StepDefinition[]): StepCatalog {
    return new StepCatalog([...this.steps.values(), ...definitions]);
  }

  /** Whether a pipeline needs the headed browser for any of its steps. */
  needsHeaded(steps: readonly { type: string; with?: Record<string, unknown> }[]): boolean {
    return steps.some((step) => {
      const headed = this.get(step.type)?.headed;
      return headed === true || (headed === "input" && step.with?.headed === true);
    });
  }

  /**
   * A run's side-effect step that failed or was left running: it may have gone out (an email, a form), so the run
   * can't go on from it; a new run, after the user checked (M17-T1). Undefined when there is none (M73-T4).
   */
  unsureSideEffect<S extends { status: string; type: string }>(steps: readonly S[]): S | undefined {
    return steps.find((s) => (s.status === "FAILED" || s.status === "RUNNING") && this.get(s.type)?.sideEffect);
  }
}

const Items = z.array(z.record(z.string(), z.unknown())).describe("list of objects");

/** http.fetch's headers (M29-T5): a token, as HTTP allows; the ones the connection itself sets can't be given. */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
const FIXED_HEADERS = ["host", "connection", "content-length", "transfer-encoding", "cookie"];
const HttpHeaders = z
  // M58-T2: a header whose value the data doesn't have ({{item.authorization}} of a runbook without a token) isn't sent.
  .record(z.string(), z.string().max(8000).optional())
  .refine(
    (headers) => Object.keys(headers).every((name) => HEADER_NAME.test(name)),
    "header names are letters, digits and -, e.g. Authorization",
  )
  .refine((headers) => Object.keys(headers).every((name) => !FIXED_HEADERS.includes(name.toLowerCase())), `not ${FIXED_HEADERS.join(", ")}`)
  .transform((headers) => Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined)) as Record<string, string>)
  .optional()
  .describe('request headers, e.g. Authorization: "Bearer {{cred:github}}"');
const HttpQuery = z
  // M73-T3: a number or true/false from the data (a place's latitude in an API's JSON) goes as its text; a missing
  // value or a list is still refused as not text.
  .record(
    z.string().min(1).max(100),
    z.preprocess((value) => (typeof value === "number" || typeof value === "boolean" ? String(value) : value), z.string().max(2000)),
  )
  .optional()
  .describe('added to the address\'s query, e.g. appid: "{{cred:openweather}}"');

/**
 * One fetched email (email.fetch). Text only: attachments are listed, never downloaded. `from` and `replyTo` are
 * addresses as the message carries them, so a reply's recipient can be checked against them (provenance).
 */
export const EmailMessageSchema = z.object({
  uid: z.number().int(),
  messageId: z.string(),
  /** The thread's first Message-ID (References, else In-Reply-To, else its own). */
  threadId: z.string(),
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  from: z.string(),
  fromName: z.string().nullable(),
  replyTo: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  date: z.string(),
  text: z.string(),
  attachments: z.array(z.object({ filename: z.string().nullable(), contentType: z.string(), size: z.number().int() })),
  /** M50-T7: the email account (its id) it was read from: a reply goes out from it. */
  account: z.string().nullable().optional(),
  /**
   * M59-T7: a delivery report (a bounce): the address it is about, its status, and whether it failed for good (5.x.x).
   * Read from the report itself; null for any other message.
   */
  bounce: z.object({ recipient: z.string(), status: z.string(), permanent: z.boolean() }).nullable().optional(),
});
export type EmailMessage = z.infer<typeof EmailMessageSchema>;

/** M47: what a check says: up or down, how fast, why not; `refused` when the address isn't one it may reach. */
const CheckResult = z.object({
  state: z.enum(["up", "down"]),
  up: z.boolean(),
  ms: z.number().int().nullable(),
  error: z.string().nullable(),
  refused: z.boolean(),
  checkedAt: z.string(),
  address: z.string().nullable().describe("the IP it connected to"),
});

/** M49: a photo or a file sent to the Storm bot, as a telegram.command brings it: file.keep downloads it. */
export const TelegramFileSchema = z.object({
  telegramFileId: z.string().min(1).max(300),
  name: z.string(),
  mime: z.string(),
  size: z.number().int(),
  /** M80: the App bot it was sent to (only its token opens the file); left out, the Storm bot. */
  botId: z.string().optional(),
});

/** M46: a stored file as an entity holds it (FileRef). */
const FILE_REF_SCHEMA = z.object({ id: z.string(), name: z.string(), mime: z.string(), size: z.number() });

/** M59-T1: an email's attachments at most: as many, and as large together (what mail servers take, base64 added). */
export const MAX_ATTACHMENTS = 20;
export const MAX_ATTACHMENTS_BYTES = 18 * 1_048_576;

/**
 * M59-T1: email.send's attachments, entity files of the pipeline's App: one file field ({{trigger.item.document}}) or
 * a list of them ({{pick.selected.document}}), lists in it flattened; an entity without one (null) leaves nothing.
 * None at all: no `attachments` in the payload.
 */
const Attachments = z.preprocess(
  (value) => {
    if (value === undefined) return undefined;
    const files = (Array.isArray(value) ? value.flat() : [value]).filter((f) => f !== null && f !== undefined && f !== "");
    return files.length > 0 ? files : undefined;
  },
  z
    .array(FILE_REF_SCHEMA)
    .max(MAX_ATTACHMENTS, `at most ${MAX_ATTACHMENTS} attachments`)
    .refine((files) => files.reduce((sum, f) => sum + f.size, 0) <= MAX_ATTACHMENTS_BYTES, `attachments are at most ${MAX_ATTACHMENTS_BYTES / 1_048_576} MB together`)
    .optional()
    .describe("a data item's file field ({{trigger.item.document}}) or a list of them"),
).optional();

const Messages = z.array(EmailMessageSchema).describe("list of emails");

/**
 * M50-T8: which of the user's Google accounts: a google slot's name (the user picks the account on the pipeline's or
 * its App's page). Left out: the default account.
 */
const GoogleAccount = z
  .string()
  .min(1)
  .max(200)
  .nullable()
  .optional()
  .describe('a google slot, e.g. "work" (the user picks the account); default: the default account');
/** M50-T8: a calendar of the account, by its id; usually a setting: {{setting.calendar}}. */
const CalendarId = z
  .string()
  .trim()
  .max(300)
  .optional()
  .describe('the calendar\'s id (Google Calendar → its settings → Calendar ID), e.g. "{{setting.calendar}}"; default: the primary one');

/**
 * M50-T7: which of the user's email accounts: an email slot's name (the user picks the account on the pipeline's or
 * its App's page), or a message's `account` ({{item.account}}: a reply goes out from the account it came to). Left
 * out: the default account.
 */
const EmailAccount = z
  .string()
  .min(1)
  .max(200)
  .nullable()
  .optional()
  .describe('an email slot, e.g. "work" (the user picks the account), or {{item.account}}; default: the default account');

/** A file of a topic's source that changed (M43): git.changes' and drive.changes' output, topic.index's input. */
const SourceChangeSchema = z.object({
  topic: z.string(),
  topicId: z.string(),
  sourceId: z.string(),
  repo: z.string(),
  path: z.string(),
  status: z.enum(["added", "modified", "removed"]),
  commit: z.string(),
  commitDate: z.string(),
  url: z.string(),
  fileId: z.string().optional().describe("a Drive file's id"),
  mimeType: z.string().optional().describe("a Drive file's type"),
});
const SourceReadSchema = z.object({
  sourceId: z.string(),
  topic: z.string(),
  repo: z.string(),
  title: z.string().optional().describe("a Drive folder's name"),
  from: z.string().nullable(),
  to: z.string(),
  date: z.string(),
});
/** A changed file with its text, as topic.index hands it on to topic.extract. */
const SourceFileSchema = SourceChangeSchema.extend({
  text: z.string(),
  firstRead: z.boolean().default(false).describe("the source's first read: indexed, not read for facts"),
});

/**
 * A fact topic.extract proposes for one of the user's topics (M42-T2), or a tidy-up of its facts topic.tidy proposes
 * (M44-T8: merge, retire); topic.apply writes it once approved at a gate.
 */
export const TopicProposalSchema = z.object({
  /** One line, for the gate and the history: "Orion: Launch date: February → March (Maria, 2026-11-12)". */
  title: z.string(),
  quote: z.string().max(500),
  kind: z.enum(["new", "change", "conflict", "merge", "retire"]),
  topic: z.string(),
  topicId: z.string(),
  about: z.string().min(1).max(120),
  statement: z.string().min(1).max(1000),
  /** retire: the fact that no longer holds. */
  replaces: z.object({ topicFactId: z.string(), about: z.string(), statement: z.string() }).nullable(),
  /** merge: the facts that `about` and `statement` say together (two or more), each superseded by the new one. */
  merges: z.array(z.object({ topicFactId: z.string(), about: z.string(), statement: z.string() })).optional(),
  /** merge, retire: why, in a few words ("the kickoff is past"). */
  why: z.string().max(300).optional(),
  /**
   * An email (messageId: its Message-ID), a file of a topic's source (M43: messageId "owner/repo:path"), the user's edit
   * of a draft (M44-T3), or the tidy-up (M44-T8: the facts themselves).
   */
  source: z.object({
    kind: z.enum(["email", "file", "edit", "tidy"]).default("email"),
    messageId: z.string(),
    from: z.string(),
    subject: z.string(),
    date: z.string(),
    url: z.string().optional(),
    commit: z.string().optional(),
  }),
});
export type TopicProposal = z.infer<typeof TopicProposalSchema>;

/**
 * Which topic's memory a draft uses (M42-T3): auto (the email's topics not waiting for the user), none, or one by its
 * acronym (M74-T6a2: no topic has "auto" or "none" for one).
 */
const Topic = AcronymSchema.default("auto").describe('"auto": the email\'s (or its thread\'s) linked or confirmed topics; "none"; or a topic\'s acronym');
/** M74-T6a2: topics by their acronyms, which a saved version holds by id. */
const TopicAcronyms = z.array(AcronymSchema);
/** What a draft drew on, for the gate: the facts it used, with their sources. */
const DrewOn = z.array(z.string()).describe("the topic facts the text relies on, each with its source; empty without a topic");

const FilterCondition = z.object({
  field: z.string().min(1),
  op: z.enum(CONDITION_OPS),
  value: z.unknown(),
});

const Selector = z.string().min(1).max(500);
/** A date and time: ISO 8601 with an offset (2026-11-12T10:00:00+02:00, …Z), or without one (read in `timeZone`). */
const DateTimeText = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/,
    "an ISO 8601 date and time, e.g. 2026-11-12T10:00:00+02:00",
  );
const TimeZone = z
  .string()
  .default(defaultTimeZone)
  .refine(isTimeZone, "an IANA time zone, e.g. Europe/London")
  .describe("for times without an offset (default: the server's time zone)");

/**
 * A collection of the user's own for data.save and data.history (M13), by its acronym (M74-T6d2), e.g. "prices": a saved
 * version holds its id; the first run that writes into it makes it.
 */
const CollectionAcronym = AcronymSchema.describe('a collection of yours, by its acronym, e.g. "prices"');

/** A stored document (Documents page) by its acronym (M74-T6b2), e.g. "cv_main": a saved version holds its id. */
const DocumentAcronym = AcronymSchema.describe('a stored document\'s acronym, e.g. "cv_main"');

/** Where a value typed into a form came from (M10, M15). */
export const ANSWER_SOURCES = ["profile", "written", "fact", "asked", "none"] as const;

export const FORM_FIELD_TYPES = [
  "text",
  "email",
  "tel",
  "url",
  "number",
  "date",
  "textarea",
  "select",
  "radio",
  "checkbox",
  "file",
] as const;

/** One field of an external form, as browser.mapForm read it, with the value to type (docs/design.md §2.2, map → gate → act). */
export const FormFieldSchema = z.object({
  /** How the field is found on the page (a CSS selector browser.mapForm built from its id or name). */
  key: z.string().min(1).max(500),
  label: z.string().max(300),
  type: z.enum(FORM_FIELD_TYPES),
  required: z.boolean(),
  /** select and radio: the choices. */
  options: z.array(z.string().max(300)).max(200).optional(),
  /** What to type or pick; a checkbox: true or false; null: left as it is. File fields get files, not values. */
  value: z.union([z.string().max(10_000), z.boolean()]).nullable(),
  /** Where the value came from: the user's profile, written for this job, a fact, an answer to a question, or nothing. */
  source: z.enum(ANSWER_SOURCES).default("none"),
  /** The fact it came from (source fact or asked, M15): the gate shows it. */
  fact: z.object({ factId: z.uuid(), question: z.string().max(300) }).optional(),
  /**
   * A question that checks for a person ("104-43="): never answered by the step; the user answers it in the live view
   * before the form goes (it may change on every load).
   */
  human: z.boolean().optional(),
});
export type FormField = z.infer<typeof FormFieldSchema>;

/**
 * A stored document attached to a file field: bound by content, so a document replaced after approval doesn't go.
 * M74-T6b2: the document by its acronym, and the exact file approved by its id.
 */
export const FormFileSchema = z.object({
  key: z.string().min(1).max(500),
  document: DocumentAcronym,
  documentFileId: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  filename: z.string().min(1).max(200),
});
export type FormFile = z.infer<typeof FormFileSchema>;

/** One of the user's stored documents, bound by content (file.read's output, browser.upload's file). */
export const DocumentFileSchema = FormFileSchema.omit({ key: true });

/**
 * An element browser.agent acted on, as browser.submit finds it again: a CSS selector built from the page (its id,
 * its name, or its position under the nearest id), checked against the role and name the agent saw.
 */
export const ElementTargetSchema = z.object({
  css: z.string().min(1).max(500),
  role: z.string().max(40),
  name: z.string().max(300),
});
export type ElementTarget = z.infer<typeof ElementTargetSchema>;

/** One action of browser.agent's fixed set (docs/design.md §2.4), as browser.submit repeats it. Attach uses an approved file only. */
export const AgentActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("navigate"), url: z.url({ protocol: /^https?$/ }) }),
  z.object({ kind: z.literal("click"), target: ElementTargetSchema }),
  z.object({
    kind: z.literal("type"),
    target: ElementTargetSchema,
    value: z.string().max(10_000),
    source: z.enum(ANSWER_SOURCES).default("none"),
  }),
  z.object({ kind: z.literal("select"), target: ElementTargetSchema, value: z.string().max(300) }),
  z.object({ kind: z.literal("check"), target: ElementTargetSchema, value: z.boolean() }),
  z.object({ kind: z.literal("attach"), target: ElementTargetSchema, document: DocumentAcronym }),
]);
export type AgentAction = z.infer<typeof AgentActionSchema>;

/** The steps available so far: data, LLM, gates and notifications (M2), email (M4), browser (M8), recipes and jobs (M9), forms (M10), the agent (M11). */
export const CORE_STEPS: StepDefinition[] = [
  {
    type: "data.dedupe",
    description:
      "Removes items whose `key` field repeats, keeping the first; with `againstType` (a type of the pipeline's App), " +
      "also the items whose key is already a data item of it, so each comes through once.",
    sideEffect: false,
    saasSafe: true,
    retired: { againstCollection: "collections are retired: dedupe against a type of the pipeline's App (againstType: <its type>)" },
    input: z.object({
      from: Items,
      key: z.string().min(1),
      againstType: z
        .string()
        .regex(TYPE_NAME)
        .optional()
        .describe("also drop items whose key is already a data item of this type of the pipeline's App"),
    }),
    output: z.object({ items: Items, duplicates: z.number().int() }),
  },
  {
    type: "data.filter",
    description: "Keeps items matching every condition.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ items: Items, where: z.array(FilterCondition).min(1) }),
    output: z.object({ items: Items, removed: z.number().int() }),
  },
  {
    type: "data.save",
    description:
      "Saves items as data items of `type` (a type of the pipeline's App), by its key, and says what changed since the " +
      "last save; `changed` compares `fields` (default every field); `complete: true` means the items are the whole " +
      "list, so missing ones are `removed`. Each field is read as its kind, a wrong one left out and said in `invalid`, " +
      "an item without a required field not saved.",
    sideEffect: false,
    // M52: an encrypted field's value stays sealed into an encrypted field of the App (sealed again for its entity).
    keepsSealed: ["items"],
    saasSafe: true,
    retired: {
      collection: "collections are retired: save into a type of the pipeline's App (type: <its type>)",
      key: "an item's key is its type's (key: in the App's type)",
    },
    input: z.object({
      items: Items,
      fields: z.array(z.string().min(1)).min(1).optional().describe("the fields whose change counts (default: all)"),
      complete: z.boolean().default(false).describe("the items are the whole list: saved ones missing from it are removed"),
      type: z
        .string()
        .regex(TYPE_NAME, "a type of the pipeline's App, e.g. job")
        .describe("a data type of the pipeline's App"),
      stage: z
        .string()
        .trim()
        .min(1)
        .max(40)
        .optional()
        .describe("with type: move each item to this stage, as its type's moves allow a pipeline"),
    }),
    output: z.object({
      /** A dry run: that nothing was saved, and what a run would save (the counts are that). */
      preview: z.string().optional(),
      saved: z.number().int(),
      created: z.number().int(),
      skipped: z.number().int(),
      /** Not saved before. */
      added: Items,
      /** Saved before with other values in `fields`: the item, and those fields before and after. */
      changed: z.array(
        z.object({
          key: z.string(),
          item: z.record(z.string(), z.unknown()),
          before: z.record(z.string(), z.unknown()),
          after: z.record(z.string(), z.unknown()),
        }),
      ),
      /** With `complete: true`, saved before and missing now (the last saved values). */
      removed: Items,
      /** With `type`: items with fields that aren't their kind (left out), or not saved (`saved: false`). */
      invalid: z.array(z.object({ key: z.string().nullable(), saved: z.boolean(), problems: z.array(z.string()) })).default([]),
    }),
  },
  {
    type: "data.read",
    description:
      "Reads data items of a type of the pipeline's App, as items: their fields, mine included. `where` keeps " +
      'those matching every condition (as data.filter, on the type\'s fields), `sort` orders them ("-salary": highest ' +
      "first), `limit` caps them; `removed: true` reads the removed ones instead. `stageDates: true` adds " +
      '"@stages": when each data item first reached each stage (data.save never keeps an @ name).',
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      type: z.string().regex(TYPE_NAME, "a type of the pipeline's App, e.g. job"),
      where: z.array(FilterCondition).min(1).optional(),
      sort: z
        .string()
        .regex(/^-?[A-Za-z_@][\w.@-]*$/, '"field" or "-field"')
        .optional(),
      limit: z.number().int().min(1).max(1000).default(100),
      removed: z.boolean().default(false),
      stageDates: z
        .boolean()
        .default(false)
        .describe('with stages: each item\'s "@stages", when it first reached each stage, e.g. { applied: "2026-11-02T…" }'),
    }),
    output: z.object({ items: Items, count: z.number().int() }),
  },
  {
    type: "data.history",
    description:
      "Keeps a number per item over time (a price, a count) in `collection` (an acronym, e.g. prices; the first run that " +
      "records makes it) by `key`, and adds `history` to each item: " +
      "previous, change, changePct, min, max, count, direction (new, up, down, same), lowest (the lowest so far), " +
      "usualChange (the median change between the earlier values, once there are 3) and vsUsual (change ÷ usualChange: " +
      "3 is three times the usual growth), median (of the earlier values kept, once there are 2) and vsMedian (value ÷ " +
      'median: 1.3 is 30% above the usual). The value may be text such as "1 299,00 лв.". Filter on it with ' +
      "data.filter, e.g. history.change lt 0, or tell once with data.alert, e.g. history.vsUsual above 3.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      items: Items,
      collection: CollectionAcronym,
      key: z.string().min(1),
      value: z.string().min(1).describe("the field holding the number"),
      keep: z.number().int().min(2).max(365).default(60).describe("values kept per key"),
    }),
    output: z.object({ items: Items, recorded: z.number().int(), unreadable: z.number().int() }),
  },
  {
    type: "data.map",
    description:
      "Reshapes JSON (an API's answer, a step's items) into `items` with a JSONata expression. One item per hour from " +
      'parallel arrays: `$map(hourly.time, function($t, $i) { { "time": $t, "temp": hourly.temperature_2m[$i] } })`; ' +
      'one summary item: `{ "place": "Sofia", "min": $min(hourly.temperature_2m) }`. A list of objects becomes the ' +
      "items, one object a single item, anything else { value }. Write `{ {` with a space: `{{` starts a reference. " +
      "It reads only its input: no network, no code, stopped after a second. `$today` is today's date (YYYY-MM-DD) and " +
      "`$time` the time of day (HH:MM) in Storm's time zone: compare a date with `$today`, a date and time without an " +
      'offset with `$today & "T" & $time`; `$now()` is the instant, in UTC.',
    sideEffect: false,
    // M52: an App's encrypted values go through as they are (sealed): only http.request opens them, later.
    keepsSealed: ["from"],
    saasSafe: true,
    input: z.object({
      from: z.unknown().describe("the JSON to read, e.g. {{forecast.json}} or {{search.items}}"),
      expression: z.string().min(1).max(4000).refine(isJsonata, "a JSONata expression (see jsonata.org)").describe("JSONata"),
      maxItems: z.number().int().min(1).max(5000).default(500),
    }),
    output: z.object({ items: Items, value: z.unknown() }),
  },
  {
    // M75-T1: a mapper, from the type's side; data.map stays for what computes.
    type: "data.mapTo",
    description:
      "Puts items of another shape (an API's answer, a database's rows, a feed's items) onto a data type of the " +
      "pipeline's App: `fields` gives, for each field of the type, the path of its value in an item: " +
      '`{ issuer: issuer.legalName, amount: total.amount, due_date: dueDate, tags: "labels[].name" }` (keys with dots, ' +
      "an element by index lines[0], every element [] for a list field). Each value is read as its field's kind; an item " +
      "whose key or a required field is missing, or a value isn't its kind, is left out and said in `invalid`. The items " +
      "it gives have the type's shape, for data.save. Nothing computed: a sum, a join or a condition is data.map's.",
    sideEffect: false,
    // An App's encrypted values go through as they are (sealed), into an encrypted field.
    keepsSealed: ["items"],
    saasSafe: true,
    input: z.object({
      items: z.array(z.unknown()).max(5000).describe("the items to map, e.g. {{fetch.items}}"),
      type: z.string().regex(TYPE_NAME, "a type of the pipeline's App, e.g. bill").describe("a data type of the pipeline's App"),
      fields: z
        .record(z.string().min(1), z.string().trim().min(1).max(200))
        .refine((fields) => Object.keys(fields).length > 0, "maps one field at least")
        .describe("each field of the type, by the path of its value in an item (issuer.legalName)"),
    }),
    output: z.object({
      items: Items,
      /** Left out, by their place in `items`: the key when it was read, and why. */
      invalid: z.array(z.object({ index: z.number().int(), key: z.string().nullable(), problems: z.array(z.string()) })),
    }),
  },
  {
    type: "data.alert",
    description:
      "Tells once when a number crosses a line, and once when it is back: each item's `value` against `below` or " +
      "`above`, per `key`, remembered between runs. `crossed` has the items that went past the line in this run, " +
      "`cleared` those back past `clearAt` (default: the line; set it a little further, e.g. below 10 and clearAt 12, " +
      "so a value going back and forth isn't told every time). Each gets `alert` (value, line, since); `text` says " +
      "both, a line each, for a message with `when` ({{alert.text}}). A dry run remembers nothing. \"Tell me when it " +
      "goes below / above N\" on a schedule is this, not data.filter, which would tell on every run. An API's JSON that " +
      "isn't a list of objects is shaped with data.map first; \"faster than usual\" is data.history, then this on " +
      "history.vsUsual.",
    sideEffect: false,
    saasSafe: true,
    input: z
      .object({
        items: Items,
        key: z.string().min(1).describe("the field naming what is measured, e.g. place or table"),
        value: z.string().min(1).describe("the field holding the number, e.g. min or history.vsUsual"),
        below: z.number().optional(),
        above: z.number().optional(),
        clearAt: z.number().optional().describe("back to normal past this (default: the line)"),
        label: z.string().min(1).optional().describe("the field naming an item in `text` (default: key)"),
      })
      .refine((input) => (input.below === undefined) !== (input.above === undefined), "either below or above")
      .refine(
        ({ below, above, clearAt }) =>
          clearAt === undefined || (below !== undefined ? clearAt >= below : above === undefined || clearAt <= above),
        "clearAt is on the normal side of the line: at or over `below`, at or under `above`",
      ),
    output: z.object({
      crossed: Items,
      cleared: Items,
      /** Past the line after this run, these included. */
      active: z.number().int(),
      text: z.string(),
      unreadable: z.number().int(),
    }),
  },
  {
    type: "http.fetch",
    description:
      "Reads addresses without a browser (GET only, no cookies): RSS/Atom feeds become `items` (title, url, published, " +
      "summary, id, source), JSON is `json` (a list, or the list at `itemsAt`, also becomes `items`), anything else " +
      "`text`. Only hosts in policy.allowedDomains, never private or CGNAT/Tailscale addresses. Unchanged since the last read " +
      "(ETag / Last-Modified), it reuses what it read then. An API key goes in `headers` or `query` as {{cred:name}} " +
      "(a stored credential): it is sent only to the hosts the credential allows, also after a redirect. An App's " +
      "credential field (or encrypted one) from data.read goes there too, as {{owner.value.token}}, opened only as it is sent. " +
      "A `url` that is a field of mine of an App's data item (a Feed's url the user typed: {{item.url}} over data.read's " +
      "items) is read though its host isn't in allowedDomains, still never at a private address. An answer other than 2xx " +
      "fails the step, unless its status is in `answerStatuses` (a 4xx that is an answer: a registry's 404 for a free " +
      "domain): then its document has the status, no items, the body as `json` when it is JSON, and it isn't cached.",
    sideEffect: false,
    saasSafe: true,
    reads: ["url", "urls"],
    ownAddress: "url",
    primary: ["url"],
    acceptsCredentials: ["headers", "query"],
    // M57: an App's credential field (or an encrypted one), opened only as it is sent.
    acceptsSealed: ["headers", "query"],
    input: z.object({
      url: z.string().url().optional(),
      urls: z.array(z.string().url()).min(1).max(25).optional(),
      headers: HttpHeaders,
      query: HttpQuery,
      itemsAt: z.string().min(1).optional().describe("for JSON: the dotted path of the list to use as items, e.g. data.items"),
      maxItems: z.number().int().min(1).max(500).default(100),
      maxKb: z.number().int().min(1).max(5120).default(1024),
      timeoutSeconds: z.number().int().min(2).max(60).default(20),
      // M84-T2 (G11): the 4xx statuses that are an answer, not a failure; never the credential's or the rate limit's.
      answerStatuses: z
        .array(
          z
            .number()
            .int()
            .min(400, "only a 4xx can be an answer: a 5xx is the server's failure")
            .max(499, "only a 4xx can be an answer: a 5xx is the server's failure")
            .refine((status) => !NEVER_AN_ANSWER.includes(status), "401, 403, 407 and 429 say the credential or the rate limit: they always fail"),
        )
        .min(1)
        .max(10)
        .optional()
        .describe("4xx statuses read as an answer, not a failure: [404] for an address that may not be there"),
    }),
    output: z.object({
      items: Items,
      json: z.unknown(),
      text: z.string(),
      documents: z.array(
        z.object({
          url: z.string(),
          status: z.number().int(),
          notModified: z.boolean(),
          contentType: z.string(),
          title: z.string().nullable(),
          truncated: z.boolean(),
        }),
      ),
    }),
  },
  {
    type: "http.request",
    description:
      "Changes something at an API: one POST, PUT, PATCH or DELETE, with `body` sent as JSON. A side effect: it waits " +
      "at its gate, which shows the method, address, headers and body, until the user presses Act. The address's host is a " +
      "target (policy.allowedDomains, or approved at the gate); never a private or CGNAT/Tailscale address, and a redirect " +
      "isn't followed. An API key goes in `headers` or `query` as {{cred:name}}, sent only to the hosts the credential " +
      "allows. An App's encrypted field ({{item.value}}) goes only here, in headers, query or body: shown as *** at the " +
      "gate, opened only as the request is sent; {{item.value | sealedBox: key.json.key}} sends it sealed to an API's public " +
      "key (GitHub's secrets), {{x | base64}} as base64. An answer other than 2xx fails the step. Output: status, json (when the " +
      "answer is JSON), text.",
    sideEffect: true,
    targets: { url: "domain" },
    acceptsCredentials: ["headers", "query"],
    acceptsSealed: ["headers", "query", "body"],
    saasSafe: true,
    input: z.object({
      method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
      url: z.url({ protocol: /^https?$/ }),
      headers: HttpHeaders,
      query: HttpQuery,
      body: z.unknown().optional().describe("sent as JSON, e.g. { title: ..., labels: [storm] }"),
      timeoutSeconds: z.number().int().min(2).max(60).default(20),
    }),
    output: z.object({ status: z.number().int(), json: z.unknown(), text: z.string() }),
  },
  {
    type: "http.session",
    description:
      "Logs in to an API for this run: one POST, `body` sent as JSON, holding what the user typed: literals, " +
      "fields of a type of mine, and a secret (an encrypted field, a credential field, or {{cred:name}} in `headers`), " +
      "never outside data or LLM text. Of the answer it keeps only the fields named in `keep`, each sealed (*** " +
      "wherever shown); the rest (an email, a refresh token) is dropped. A kept field goes only into http.request's or " +
      "http.fetch's `headers` or `query` (Authorization: \"Bearer {{session.accessJwt}}\"), only to the host that gave it, " +
      "only in this run. No gate: it changes nothing. Only hosts in policy.allowedDomains, never a private address. A " +
      "wrong password fails as auth.",
    sideEffect: false,
    saasSafe: true,
    reads: ["url"],
    acceptsCredentials: ["headers"],
    acceptsSealed: ["headers", "body"],
    input: z.object({
      url: z.url({ protocol: /^https?$/ }),
      headers: HttpHeaders,
      body: z.record(z.string(), z.unknown()).optional().describe("sent as JSON, e.g. { identifier: ..., password: ... }"),
      keep: z
        .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "a field of the answer, by its name"))
        .min(1)
        .max(5)
        .describe("the answer's top-level fields to keep, sealed, e.g. [accessJwt]"),
      timeoutSeconds: z.number().int().min(2).max(60).default(20),
    }),
    // Each field of `keep`, sealed: typed by the compiler from it.
    output: z.object({}).catchall(z.unknown()),
  },
  {
    type: "http.check",
    description:
      "Checks whether a web address answers (an uptime monitor): `state` up or down, the HTTP `status`, `ms` to " +
      "the answer, and for https the certificate's expiry (`certExpires`, `certDays`). Up: the status is `expect`, else " +
      "any 2xx or 3xx. It never fails the step (a timeout, a refused connection, a bad certificate are `down` with the " +
      "`error`). It reads the page only with `match`, a JSONata expression over its first 64 KB (`$` the page as JSON, " +
      "`$text` as text): then up also needs it to be true, e.g. `status = \"ok\"` or `$contains($text, \"pong\")`. The " +
      "output says only whether it matched (`matched`), never any of the page; `match` is written in the pipeline or is " +
      "a field of mine, as the address. The address is written in the pipeline or comes from a field of mine of an " +
      "App's data item (a Monitor's url the user typed): only such a one may be a private, LAN or Tailscale address; a " +
      "cloud's metadata or a link-local address never. `ignoreTlsErrors` for a self-signed certificate on your network.",
    sideEffect: false,
    saasSafe: true,
    checks: "url",
    ownExpression: ["match"],
    input: z
      .object({
        url: z.url({ protocol: /^https?$/ }),
        method: z.enum(["GET", "HEAD"]).default("GET"),
        expect: z
          .number()
          .int()
          .min(100)
          .max(599)
          .nullable()
          .optional()
          .describe("the status that means up; default (or null) any 2xx or 3xx"),
        match: z
          .string()
          .max(500)
          .nullable()
          .optional()
          .describe('JSONata the page must make true to be up ($: the page as JSON; $text: as text), e.g. status = "ok"; empty: the page is never read'),
        ignoreTlsErrors: z.boolean().default(false),
        timeoutSeconds: z.number().int().min(1).max(60).default(10),
      })
      .refine((input) => !(input.method === "HEAD" && input.match), { message: "a HEAD answer has no page: match needs GET", path: ["match"] }),
    output: CheckResult.extend({
      status: z.number().int().nullable(),
      certExpires: z.string().nullable().describe("YYYY-MM-DD"),
      certDays: z.number().int().nullable().describe("days until the certificate expires"),
      matched: z.boolean().nullable().describe("with match: whether the page made it true; null when the page wasn't read"),
    }),
  },
  {
    type: "net.check",
    description:
      "Checks whether a host answers: `kind` tcp (a connection to `port`) or ping (one ICMP echo). `state` up or " +
      "down, `ms`, `error`. Never fails the step. The host is written in the pipeline or comes from a field of mine of " +
      "an App's data item: only such a one may be a private, LAN or Tailscale address; a cloud's metadata or a link-local " +
      "address never. Ping needs the system's ping and ICMP allowed: where it isn't, the check says so (use tcp).",
    sideEffect: false,
    saasSafe: true,
    checks: "host",
    input: z.object({
      host: z.string().min(1).max(255).describe("a name or an IP address, e.g. nas.home.example or 192.168.1.20"),
      kind: z.enum(["tcp", "ping"]).default("tcp"),
      port: z.number().int().min(1).max(65_535).nullable().optional().describe("tcp: the port"),
      timeoutSeconds: z.number().int().min(1).max(60).default(5),
    }),
    output: CheckResult,
  },
  {
    type: "db.query",
    description:
      "Reads a PostgreSQL database: one SQL query, its rows as items (column names as fields; counts as numbers, dates " +
      "as ISO text). `connection` is {{cred:name}}, a database credential: its connection URL, the server among its " +
      "allowed hosts (the only way to reach a private or CGNAT/Tailscale address). Read-only: the query runs as a subquery " +
      "(SELECT, VALUES, WITH … SELECT), one statement, in a READ ONLY transaction rolled back afterwards, stopped after " +
      "`timeoutSeconds`; at most `maxRows` rows (`truncated` says there were more). Values as $1, $2 from `params`, " +
      "never pasted into the SQL. Use a database user that may only read.",
    sideEffect: false,
    saasSafe: false,
    acceptsCredentials: ["connection"],
    input: z.object({
      connection: z.string().regex(CRED_VALUE, "a database credential, {{cred:name}}"),
      sql: z
        .string()
        .min(1)
        .max(20_000)
        .describe("one query that reads, e.g. SELECT relname AS table, n_live_tup AS rows FROM pg_stat_user_tables"),
      params: z
        .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
        .max(50)
        .default([])
        .describe("the values of $1, $2, …"),
      maxRows: z.number().int().min(1).max(5000).default(500),
      timeoutSeconds: z.number().int().min(1).max(60).default(10),
    }),
    output: z.object({ items: Items, rows: z.number().int(), truncated: z.boolean(), columns: z.array(z.string()) }),
  },
  {
    type: "page.data",
    description:
      "A page's machine-readable data, any schema.org type (a Product and its offers, an Event, a Recipe, a JobPosting): " +
      "one item per page with `data` (its JSON-LD nodes: `type` is the @type's name, an enumeration its name, e.g. " +
      "availability InStock), `meta` (its meta and itemprop values by name: og:title, product:price:amount), `text` " +
      "(the page's text: a page without the data needed is read by llm.extract from it, only those pages; without " +
      "that step such a page gives nothing), `title`, `source` (page or browser; null: not read) " +
      "and `problem`. Read without a browser first; a page that refuses that, or holds no JSON-LD (of `types`, when " +
      "given) nor itemprop values, opens in the headless browser. Choosing from the data (a variant, the cheapest " +
      "offer) is data.map's. Only hosts in policy.allowedDomains, never private addresses; a `url` that is a field of " +
      "mine ({{item.url}} over data.read's items of a type of mine) is read on its own host too.",
    sideEffect: false,
    saasSafe: true,
    reads: ["url", "urls"],
    ownAddress: "url",
    primary: ["url"],
    input: z.object({
      url: z.string().url().optional(),
      urls: z.array(z.string().url()).min(1).max(25).optional(),
      types: z
        .array(z.string().regex(/^[A-Z][A-Za-z]{1,60}$/, "a schema.org type, e.g. Product"))
        .min(1)
        .max(10)
        .optional()
        .describe("the schema.org types looked for, e.g. [Product, ProductGroup]: a page without them opens in the browser"),
      browser: z.enum(["fallback", "always", "never"]).default("fallback"),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
      failWhenNone: z
        .boolean()
        .default(true)
        .describe("false: no page read at all is still items, each with its problem, not a failure (a forEach over pages)"),
    }),
    output: z.object({
      items: z.array(
        z.object({
          url: z.string(),
          title: z.string().nullable(),
          data: z.array(z.record(z.string(), z.unknown())),
          meta: z.record(z.string(), z.string()),
          text: z.string(),
          source: z.enum(["page", "browser"]).nullable(),
          problem: z.string().nullable(),
        }),
      ),
      problems: z.array(z.string()),
    }),
  },
  {
    type: "llm.classify",
    description: "Labels each item with the LLM following `instruction`; items with a `keep` label go to `kept`.",
    sideEffect: false,
    llm: true,
    llmOutput: true,
    saasSafe: true,
    input: z.object({
      items: Items,
      instruction: z.string().min(1),
      labels: z.array(z.string().min(1)).min(2).default(["keep", "drop"]),
      keep: z.array(z.string().min(1)).min(1).default(["keep"]),
    }),
    output: z.object({
      kept: Items,
      dropped: Items,
      results: z.array(z.object({ index: z.number().int(), label: z.string(), reason: z.string() })),
    }),
  },
  {
    type: "llm.score",
    description:
      "Scores each item 0–100 against `against` (a profile, a role, any criteria text); `top` keeps the best N. " +
      "`examples`: earlier items with what came of them (an outcome: an interview, a rejection, no answer), " +
      "which calibrate the scores: an item like those that went well scores higher, the criteria first.",
    sideEffect: false,
    llm: true,
    llmOutput: true,
    saasSafe: true,
    input: z.object({
      items: Items,
      against: z.string().min(1),
      instruction: z.string().optional(),
      top: z.number().int().min(1).max(100).optional(),
      examples: z
        .array(z.record(z.string(), z.unknown()))
        .max(50)
        .optional()
        .describe("earlier items and what came of them (an outcome field), to calibrate the scores, e.g. {{past.items}}"),
    }),
    output: z.object({ scored: Items, top: Items }),
  },
  {
    type: "llm.generate",
    description: "Writes text following `instruction`, using `context`.",
    sideEffect: false,
    llm: true,
    llmOutput: true,
    learns: "text",
    saasSafe: true,
    input: z.object({
      instruction: z.string().min(1),
      context: z.unknown().optional(),
      format: z.enum(["text", "markdown"]).default("text"),
    }),
    output: z.object({ text: z.string() }),
  },
  {
    type: "llm.summarize",
    description: "Summarizes `content`.",
    sideEffect: false,
    llm: true,
    llmOutput: true,
    saasSafe: true,
    input: z.object({
      content: z.unknown(),
      instruction: z.string().optional(),
      maxWords: z.number().int().min(10).max(2000).default(150),
    }),
    output: z.object({ summary: z.string() }),
  },
  {
    type: "llm.extract",
    description:
      "Reads named fields out of `content` (an email, a page's text) with the LLM: `fields` maps each name to what it " +
      "is. `values` has each as text (\"\" when the content doesn't say), `missing` the ones it doesn't, `found` is " +
      "true when none is missing. Dates and times come as ISO 8601 with the offset the content implies (else " +
      "`timeZone`'s), e.g. 2026-11-12T10:00:00+02:00. `files`: a data item's images and PDFs of the pipeline's App " +
      "({{item.scan}}, {{trigger.item.receipt}}), which the model sees too: a receipt's merchant, a warranty's date; " +
      "an empty one is skipped. Not for a score or how well something fits criteria: that is llm.score.",
    sideEffect: false,
    llm: true,
    llmOutput: true,
    saasSafe: true,
    input: z.object({
      content: z.unknown().optional(),
      files: z.array(z.unknown()).max(5).optional().describe('a data item\'s file or image fields, e.g. ["{{item.scan}}"]'),
      fields: z
        .record(z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/, "a name, e.g. due_date"), z.string().min(1).max(300))
        .refine((fields) => Object.keys(fields).length >= 1 && Object.keys(fields).length <= 20, "1 to 20 fields")
        .describe('e.g. { starts_at: "when the interview starts", company: "the company" }: named as a type\'s fields, when data.save keeps them'),
      instruction: z.string().max(2000).optional(),
      timeZone: TimeZone,
    }),
    output: z.object({ values: z.record(z.string(), z.string()), missing: z.array(z.string()), found: z.boolean() }),
  },
  {
    type: "gate.review",
    description: "Pauses the run so the user can pick which items proceed.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ items: Items, mode: z.enum(["select"]).default("select"), title: z.string().max(200).optional() }),
    output: z.object({ selected: Items }),
  },
  {
    type: "gate.act",
    description: "Shows the exact payload of the side-effect step named in `for`; it runs only after the user presses Act.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ for: z.string().min(1) }),
    output: z.object({ approved: z.boolean() }),
  },
  {
    type: "notify.telegram",
    setup: "telegram",
    description: "Sends the user a Telegram message (to the user only).",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ text: z.string().min(1).max(4000) }),
    output: z.object({ sent: z.boolean() }),
  },
  {
    type: "notify.digest",
    setup: "telegram",
    description: "Sends the user a Telegram digest of the last `hours`: what ran, what waits for the user, what failed.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ hours: z.number().int().min(1).max(168).default(24) }),
    output: z.object({ sent: z.boolean(), text: z.string() }),
  },
  {
    type: "email.fetch",
    setup: "email",
    // M50-T16: which mailbox it reads is shown up front.
    primary: ["mailbox", "account"],
    description:
      "Reads the emails that arrived since this pipeline's last run (its first run looks back `sinceDays`), oldest first, " +
      "so each email is read once; read-only (IMAP), nothing is marked or moved. `mailbox: Sent` reads the server's Sent " +
      "folder, whatever it is called there (the user's own emails). `account: topics` reads every mailbox the user's topics " +
      "read (their Mailbox sources; the default account for a topic without one): for topic.match.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      mailbox: z.string().min(1).max(200).default("INBOX"),
      limit: z.number().int().min(1).max(200).default(50),
      /** The first run of a pipeline looks back this far; later runs continue where the last one stopped. */
      sinceDays: z.number().int().min(1).max(60).default(2),
      account: EmailAccount,
    }),
    output: z.object({ messages: Messages }),
  },
  {
    type: "email.classify",
    description:
      "Labels each email with the LLM following `instruction`; emails with a `keep` label go to `kept`. With `answerable` " +
      "(on when `keep` has `reply`), an email that can't be answered (a no-reply sender, or the user's own to themselves) is never kept.",
    sideEffect: false,
    llm: true,
    llmOutput: true,
    saasSafe: true,
    input: z.object({
      messages: Messages,
      instruction: z.string().min(1),
      labels: z.array(z.string().min(1)).min(2).default(["reply", "skip"]),
      keep: z.array(z.string().min(1)).min(1).default(["reply"]),
      /** Only answerable emails may be kept: the rest are dropped without the LLM. Default: on when `keep` has "reply". */
      answerable: z.boolean().optional(),
    }),
    output: z.object({
      kept: Messages,
      dropped: Messages,
      results: z.array(z.object({ index: z.number().int(), label: z.string(), reason: z.string() })),
    }),
  },
  {
    type: "email.attachments",
    setup: "email",
    description:
      "Reads the text of each email's readable attachments (PDFs, Word documents, text files): `messages` come " +
      "back with `files` (filename, contentType, text, truncated) and `attachmentText`, all of it in one text, for " +
      "llm.extract's content ({{item}}). `maxFiles` per email, `maxChars` per file; a file that can't be read is left " +
      "out and said in `problems`. `mailbox` must be the one the messages were read from (email.fetch's). Put " +
      "email.classify first, so only the emails worth it are read.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      messages: Messages,
      mailbox: z.string().min(1).max(200).default("INBOX").describe("where the messages are (a UID means something only there)"),
      maxFiles: z.number().int().min(1).max(10).default(3),
      maxChars: z.number().int().min(100).max(50_000).default(8_000),
    }),
    output: z.object({
      messages: z.array(
        EmailMessageSchema.extend({
          files: z.array(z.object({ filename: z.string().nullable(), contentType: z.string(), text: z.string(), truncated: z.boolean() })),
          attachmentText: z.string(),
        }),
      ),
      read: z.number().int(),
      problems: z.array(z.string()),
    }),
  },
  {
    type: "topic.match",
    description:
      "Which of the user's topics each email belongs to: their exact directions and the thread " +
      "first, without an LLM; the cheap model only for emails no direction settles. An email may have several topics; " +
      "none is normal. Found by a direction or the thread: LINKED; only by the LLM: SUGGESTED, waiting for the user on the " +
      "Topics page; the user's own decisions stay. Use it after triage (email.classify's kept), not on all mail. `linked`: " +
      "the emails with a LINKED or CONFIRMED topic. `more`: emails that need no triage, like the user's own sent ones " +
      "(email.fetch with mailbox Sent), matched the same way. A dry run links nothing.",
    sideEffect: false,
    llm: true,
    saasSafe: true,
    input: z.object({
      messages: Messages,
      more: Messages.optional().describe("more emails, untriaged: the user's own sent ones"),
      topics: TopicAcronyms.optional().describe("only these topics, by acronym; default: every active one"),
    }),
    output: z.object({
      results: z.array(
        z.object({
          messageId: z.string(),
          topics: z.array(z.object({ topic: z.string(), status: z.string(), via: z.string(), evidence: z.string() })),
        }),
      ),
      linked: Messages,
      unlinked: Messages,
    }),
  },
  {
    type: "topic.extract",
    description:
      "What `messages` state that is worth remembering about the topics they belong to: " +
      "decisions, dates, numbers, owners, requirements, and changes to them. Only emails linked to a topic (topic.match's " +
      "`linked`; suggested links wait for the user) are read, without their quoted thread. The cheap model first asks " +
      "whether an email states anything at all (most don't); only those go to the writing model, which compares them with " +
      "the topic's current facts. `proposals`: new facts, changes (the old one superseded) and conflicts (sources " +
      "disagree), each with its source and the line that shows it; for gate.review (items: proposals, when: proposals), " +
      "then topic.apply. " +
      "Nothing is written here. Something that looks like a secret is never proposed, nor a fact the user said a source " +
      "was wrong about; a fact the user wrote or confirmed is only ever disputed, not replaced.",
    sideEffect: false,
    llm: true,
    saasSafe: true,
    input: z.object({
      messages: Messages.default([]),
      topics: TopicAcronyms.optional().describe("only these topics, by acronym; default: every active one"),
      documents: z
        .array(SourceFileSchema)
        .optional()
        .describe("topic.index's `files`, the changed files: read as evidence too (a source's first read is only indexed)"),
      matches: z
        .array(z.object({ messageId: z.string(), topics: z.array(z.object({ topic: z.string(), status: z.string() }).loose()) }).loose())
        .optional()
        .describe("topic.match's results: their linked topics count too (a dry run stores no link)"),
    }),
    output: z.object({
      proposals: z.array(TopicProposalSchema),
      title: z.string().describe('for the gate: "3 facts for Orion"'),
    }),
  },
  {
    type: "topic.apply",
    description:
      "Writes fact proposals the user approved at a gate.review of the same run (topic.extract's or topic.tidy's " +
      "proposals): a new fact, a change (the old one superseded, kept as history), a conflict (both in " +
      "dispute, for the user to settle), a merge (the facts superseded by the one that says them together) or a retired " +
      "fact (superseded, kept as history); a merge or retirement of facts that changed since is skipped. " +
      "Evidence counts by its source's date: a change older than the fact it replaces goes into the history. Each is a " +
      "change on the topic's page, which the user can undo. A proposal not approved at a gate is not written; a dry run " +
      "writes nothing.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ proposals: z.array(TopicProposalSchema) }),
    output: z.object({
      applied: z.number().int(),
      skipped: z.array(z.object({ line: z.string(), reason: z.string() })),
    }),
  },
  {
    type: "topic.tidy",
    description:
      "A periodic tidy-up of the topics' facts: for each active topic with more current " +
      "facts than fit in a draft (the room its Facts card shows), the writing model proposes to merge facts that say " +
      "parts of one thing into one statement, and to retire facts that no longer hold (a date that has passed, a status a " +
      "later fact overtook). `proposals` go to gate.review (items: proposals, when: proposals), then topic.apply: merged " +
      "facts are superseded by the new one, a retired one is kept as history; each is a change on the topic's page that " +
      "can be undone. A proposal the user left out at an earlier gate of the same pipeline isn't made again. Writes " +
      "nothing; disputes are not touched (the user settles them).",
    sideEffect: false,
    llm: true,
    saasSafe: true,
    input: z.object({
      topics: TopicAcronyms.optional().describe("only these topics, by acronym, tidied even when their facts fit; default: every active one with more than fit"),
    }),
    output: z.object({
      proposals: z.array(TopicProposalSchema),
      title: z.string().describe('for the gate: "Tidy-up: 4 proposals for Orion"'),
      topics: z.array(z.object({ topic: z.string(), facts: z.number().int(), fit: z.number().int() })).describe("the topics read"),
    }),
  },
  {
    type: "git.changes",
    description:
      "The files changed in the user's topics' GitHub sources since each was last indexed: at " +
      "each source's branch head, only text files under its path; the first read lists every one. Seeing that nothing " +
      "changed is one API call, no LLM. A private repository's token is a credential for api.github.com only. Reads " +
      "only: topic.index (with: changes, sources) indexes them and moves each source on, so a failed index is read again.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      topics: TopicAcronyms.optional().describe("only these topics' sources, by acronym; default: every active one"),
    }),
    output: z.object({
      changes: z.array(SourceChangeSchema),
      sources: z.array(SourceReadSchema).describe("each source read, from which commit to which: for topic.index"),
      problems: z.array(z.string()),
    }),
  },
  {
    type: "topic.attachments",
    description:
      "The readable attachments (PDFs, Word documents, text files) of emails linked to a topic become its sources, by reference (the " +
      "email, its mailbox and UID, the file's name: never a copy), and their passages are indexed for drafts to quote. " +
      "An attachment never changes: it is read once, again only after a rebuild on the " +
      "Topics page. `mailbox` must be the one `messages` were read from (email.fetch's; a UID means something only " +
      "there): give it the inbox's triaged emails, not the Sent folder's. A dry run reads and writes nothing.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      messages: Messages,
      mailbox: z.string().min(1).max(200).default("INBOX"),
      matches: z
        .array(z.object({ messageId: z.string(), topics: z.array(z.object({ topic: z.string(), status: z.string() }).loose()) }).loose())
        .optional()
        .describe("topic.match's results: their linked topics count too"),
    }),
    output: z.object({ added: z.number().int(), passages: z.number().int(), problems: z.array(z.string()) }),
  },
  {
    type: "drive.changes",
    description:
      "The files changed in the user's topics' Google Drive sources: a folder and its " +
      "subfolders, read through the user's Google connection (read-only Drive access, allowed at the sign-in in " +
      "Settings). Google Docs (as Markdown), Slides, PDFs, Word documents (.docx) and text files under the source's path. Seeing that nothing " +
      "changed is one call to Drive's changes list, no LLM; the first read lists the folder. A file deleted, trashed or " +
      "moved out of the folder is removed. Reads only: topic.index indexes them and moves each source on.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      topics: TopicAcronyms.optional().describe("only these topics' sources, by acronym; default: every active one"),
    }),
    output: z.object({
      changes: z.array(SourceChangeSchema),
      sources: z.array(SourceReadSchema).describe("each source read, from which page token to which: for topic.index"),
      problems: z.array(z.string()),
    }),
  },
  {
    type: "topic.index",
    description:
      "Indexes git.changes' and drive.changes' files into their topics' passages: each file split at its headings, " +
      "with its path and commit (a Drive file: its version) and, with an embeddings provider, its embedding; a removed " +
      "file's passages go. Each source is then marked read where it was read to. The index is a cache: deleted (the " +
      "topic's page: Rebuild), the next read makes the same passages. Drafts get the passages closest to the email. " +
      'Both steps\' lists go in as a list of lists: changes: ["{{repos.changes}}", "{{drive.changes}}"], the same for ' +
      "sources. `files`: the changed files with their text, for topic.extract (documents: ...). A dry run reads the " +
      "files and writes nothing.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      changes: z
        .array(z.union([SourceChangeSchema, z.array(SourceChangeSchema)]))
        .describe("git.changes' changes, or a list of git.changes' and drive.changes' changes"),
      sources: z.array(z.union([SourceReadSchema, z.array(SourceReadSchema)])).describe("their sources, the same way"),
    }),
    output: z.object({
      files: z.array(SourceFileSchema),
      passages: z.number().int(),
      removed: z.number().int(),
      problems: z.array(z.string()),
    }),
  },
  {
    type: "email.draftReply",
    description:
      "Drafts a reply to `message` in the user's voice, in the email's language, without inventing facts; or a " +
      "follow-up, when `instruction` asks for one: a short nudge on `message`, the user's own email that got no answer " +
      "(email.awaiting's), in the same thread. It reads the thread's earlier messages from the mailbox (its References) " +
      "to know what was said before, and with `topic` (default auto: the email's linked or confirmed topics) what the " +
      "user's approved memory of the topic says is true now; `drewOn` lists the facts it used, which the gate shows.",
    sideEffect: false,
    llm: true,
    llmOutput: true,
    learns: "body",
    saasSafe: true,
    input: z.object({
      message: EmailMessageSchema,
      instruction: z.string().min(1),
      /** What the reply may draw on besides the email (the user's availability, rates, links). */
      context: z.unknown().optional(),
      signature: z.string().max(500).optional(),
      topic: Topic,
    }),
    // No recipient: it always comes from the fetched email, never from the LLM.
    output: z.object({ subject: z.string(), body: z.string(), language: z.string(), drewOn: DrewOn }),
  },
  {
    type: "email.awaiting",
    setup: "email",
    description:
      "The user's sent emails that got no answer: threads whose last message is the user's (the Sent folder), older than " +
      "`afterDays`, with nothing from the other side in `mailbox` since. Every such thread, each run: keeping track is the " +
      "pipeline's (an App's type; data.dedupe against it). Draft the nudge with email.draftReply (message: " +
      "{{item.message}}, an instruction asking for a short follow-up) and send it with email.send to {{item.to}}, inReplyTo {{item.message.messageId}}, " +
      "references {{item.references}}. Read-only.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      afterDays: z.number().int().min(1).max(60).default(5).describe("how long without an answer before a follow-up"),
      lookbackDays: z.number().int().min(7).max(90).default(30).describe("sent emails older than this are left alone"),
      mailbox: z.string().min(1).max(200).default("INBOX").describe("where answers arrive"),
      sentMailbox: z.string().min(1).max(200).optional().describe("default: the server's Sent folder"),
      maxFollowUps: z.number().int().min(1).max(3).default(1).describe("follow-ups in a row without an answer, at most"),
      limit: z.number().int().min(1).max(20).default(5),
      account: EmailAccount,
    }),
    output: z.object({
      threads: z.array(
        z.object({
          threadId: z.string(),
          to: z.string().describe("who the user's email went to (its first To)"),
          subject: z.string(),
          sentAt: z.string(),
          daysWaiting: z.number().int(),
          followUps: z.number().int().describe("follow-ups already sent in a row"),
          message: EmailMessageSchema.describe("the user's email that got no answer"),
          references: z.array(z.string()).describe("the thread so far, for email.send"),
        }),
      ),
    }),
  },
  {
    type: "email.send",
    setup: "email",
    description:
      "Sends an email from one of the user's email accounts (SMTP); with `inReplyTo` (and the original's `references`) a reply in " +
      "the same thread: the message replied to is added to the references. A reply goes from the account the email came to: " +
      "account {{item.message.account}} (or the item's own `account`). `attachments`: files kept in the " +
      "pipeline's App, a data item's file field or a list of them (a receipt: {{trigger.item.document}}; the papers picked: " +
      "{{pick.selected.document}}), at most 20 and 18 MB together; the gate shows them by name and size, and only " +
      "those files go. `listUnsubscribe` (a list's email, e.g. a newsletter): a mailto: address, sent as the " +
      "List-Unsubscribe header, so the recipient's mail app shows its own Unsubscribe button, which emails that address.",
    sideEffect: true,
    targets: { to: "recipient" },
    saasSafe: true,
    input: z.object({
      to: z.email(),
      subject: z.string().min(1).max(998),
      body: z.string().min(1).max(100_000),
      inReplyTo: z.string().optional(),
      references: z.array(z.string()).max(100).optional(),
      attachments: Attachments,
      account: EmailAccount,
      listUnsubscribe: z
        .string()
        .max(500)
        .regex(/^mailto:[^\s<>,]+$/i, "a mailto: address, e.g. mailto:news@example.com?subject=unsubscribe")
        .optional()
        .describe("List-Unsubscribe: a mailto: address, e.g. mailto:news@example.com?subject=unsubscribe"),
    }),
    output: z.object({ messageId: z.string(), accepted: z.array(z.string()), from: z.string().describe("the address it went from") }),
  },
  {
    type: "calendar.find",
    setup: "google-calendar",
    description:
      "The user's Google Calendar's events between `from` and `to` (default: the next 7 days), optionally only those matching " +
      "`query` (title, description, location, guests): each with id, title, start, end, allDay, location, link, " +
      "meetLink, attendees, organizer. `none` is true when there are none (for when: a step only if the time is free).",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      from: DateTimeText.optional().describe("default: now"),
      to: DateTimeText.optional().describe("default: durationMinutes after from, else 7 days"),
      durationMinutes: z
        .number()
        .int()
        .min(1)
        .max(1440)
        .optional()
        .describe("the window from `from`, e.g. 60: what an event then would clash with"),
      query: z.string().max(200).optional(),
      timeZone: TimeZone,
      maxResults: z.number().int().min(1).max(250).default(50),
      account: GoogleAccount,
      calendar: CalendarId,
    }),
    output: z.object({ events: Items, count: z.number().int(), none: z.boolean() }),
  },
  {
    type: "calendar.create",
    setup: "google-calendar",
    description:
      "Creates an event in the user's Google Calendar: `title`, `start`, `end` or `durationMinutes`, `timeZone` (for a time " +
      "without an offset), `description`, `location`, `meet` (a Google Meet link). With `attendees`, Google emails them " +
      "an invitation from the user's account (sendInvites). An event with the same title at the same start already there is " +
      "not created again (created: false, existing). Behind a gate like every side effect. A time in an email is read " +
      "by llm.extract first (as ISO 8601, for `start`).",
    sideEffect: true,
    targets: { attendees: "recipient" },
    saasSafe: true,
    input: z.object({
      account: GoogleAccount,
      calendar: CalendarId,
      title: z.string().trim().min(1).max(300),
      start: DateTimeText,
      end: DateTimeText.optional(),
      durationMinutes: z.number().int().min(5).max(1440).default(60),
      timeZone: TimeZone,
      description: z.string().max(8000).optional(),
      location: z.string().max(500).optional(),
      attendees: z.array(z.email()).max(20).optional().describe("guests: each gets an invitation"),
      meet: z.boolean().default(false),
      sendInvites: z.boolean().default(true),
    }),
    output: z.object({
      created: z.boolean(),
      eventId: z.string(),
      link: z.string(),
      meetLink: z.string().nullable(),
      invited: z.array(z.string()),
    }),
  },
  {
    type: "flow.later",
    description:
      "Starts another pipeline (by acronym; its trigger must be { on: flow.later }) `after` a while (30m, 36h, 7d) or " +
      "`at` a time, with `data` as its {{trigger.data}}. Once, unless cancelled first: by flow.cancel with its `key`, " +
      "or by an event matching `cancelOn` (e.g. { event: entity.changed, match: { key: …, by: pipeline } }). " +
      "Another flow.later with the same key replaces it. A dry run schedules nothing. For \"later\", \"remind me in N " +
      "days\" or \"if there's no answer in N days\": the pipeline it starts does what comes then.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      pipeline: PipelineRefSchema.describe("by acronym (another App's: app/pipeline)"),
      after: z
        .string()
        .regex(/^\d{1,4}[mhd]$/, "a number and m, h or d, e.g. 7d")
        .optional(),
      at: DateTimeText.optional(),
      timeZone: TimeZone,
      data: z.record(z.string(), z.unknown()).default({}),
      key: z.string().trim().min(1).max(300).optional(),
      cancelOn: z
        .object({
          event: z.enum(["run.finished", "recipe.broken", "email.classified", "entity.changed"]),
          match: z.record(z.string().min(1), z.string()).describe("dotted paths in the event's data and the values that cancel"),
        })
        .optional(),
    }),
    output: z.object({ scheduledStartId: z.string().nullable(), fireAt: z.string(), replaced: z.number().int() }),
  },
  {
    type: "flow.cancel",
    description: "Cancels the pipeline starts flow.later scheduled with `key` and that haven't started yet.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({ key: z.string().trim().min(1).max(300) }),
    output: z.object({ cancelled: z.number().int() }),
  },
  {
    type: "browser.open",
    description:
      "Opens a page in the browser and returns its text; can sign in with a stored credential first (kept signed in " +
      "between runs). Read-only: it submits nothing but the sign-in. Headed runs can be watched live, and the user takes over " +
      "when it meets a CAPTCHA, a 2FA prompt or a page it doesn't recognize.",
    sideEffect: false,
    acceptsCredentials: true,
    headed: "input",
    saasSafe: false,
    input: z.object({
      url: z.url({ protocol: /^https?$/ }),
      /** The watchable browser (live view): for sign-ins and anything the user may have to take over. */
      headed: z.boolean().default(false).describe("watchable in the live view; one headed run at a time"),
      login: z
        .object({
          credential: z.string().regex(CRED_VALUE, 'a credential reference, e.g. "{{cred:jobs-bg}}"'),
          username: Selector.optional().describe("the username field; default: the first email/text field of the sign-in form"),
          password: Selector.optional().describe("default: the password field"),
          submit: Selector.optional().describe("default: the form's submit button"),
        })
        .optional()
        .describe("signs in when the page shows a password field, or a username field first (the password on the next page); only on the credential's allowed hosts"),
      waitFor: Selector.optional().describe("the page is ready when this appears; if it doesn't, the user takes over"),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
    }),
    output: z.object({
      url: z.string(),
      title: z.string(),
      text: z.string(),
      signedIn: z.boolean().describe("it filled the sign-in form in this run"),
    }),
  },
  {
    type: "browser.extract",
    description:
      "Reads a list (e.g. job postings) from a site with saved recipes (Recipes page), headless and without an LLM: " +
      "every page up to the recipe's limit, each item's fields plus `source` (the recipe's acronym). A list param runs one " +
      "search per value. Read-only. Fails clearly, and marks the recipe broken, when the page no longer matches it; " +
      "with `fallback`, browser.agent finds the list instead and a fixed recipe is proposed for the user to approve, read with now. " +
      "Recipes are named by acronym (snake_case); a saved version holds their ids. A site without a recipe can't be read " +
      "yet: the user teaches it first (Recipes page, Teach); a pipeline may name the recipe it will have (e.g. \"jobs_search\").",
    sideEffect: false,
    saasSafe: false,
    input: z.object({
      recipes: z.array(RecipeAcronymSchema).min(1).max(5).describe('saved recipes by acronym, e.g. ["jobs_search"]'),
      params: z
        .record(z.string(), z.union([z.string(), z.array(z.string()).min(1).max(10)]))
        .default({})
        .describe("the recipes' params; a list: one search per value"),
      maxItems: z.number().int().min(1).max(500).default(200),
      fallback: z.boolean().default(false).describe("a broken recipe: the agent finds the list and proposes a fix (LLM cost)"),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
    }),
    output: z.object({ items: Items, pages: z.number().int() }),
  },
  {
    type: "browser.details",
    description:
      "Opens each item's own page (the link field the recipe's `detail` names, on the recipe's site) and adds the " +
      "recipe's detail fields to it (a job ad's description, a listing's photos), headless and without an LLM, at the " +
      "recipe's pace. Put it after data.dedupe so only new items are opened. Items over maxItems, or whose page " +
      "fails, come back as they were. Fails when none of the pages opened has the detail fields (the pages changed). Read-only. " +
      "Only for a recipe with detail fields, when the user says it has them (what to read on each item's page): on one " +
      "without them it fails.",
    sideEffect: false,
    saasSafe: false,
    primary: ["items"],
    input: z.object({
      recipe: RecipeAcronymSchema.describe("the saved recipe the items came from (by acronym), with a `detail` section"),
      items: Items.describe('items browser.extract read with it, e.g. "{{fresh.items}}"'),
      maxItems: z.number().int().min(1).max(100).default(20).describe("how many item pages to open at most"),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
    }),
    output: z.object({
      items: Items.describe("every item given, those opened with the detail fields added"),
      opened: z.number().int().describe("item pages opened"),
      found: z.number().int().describe("of them, pages that had the detail fields"),
    }),
  },
  {
    type: "browser.teach",
    description:
      "Makes a recipe for browser.extract, once per site and not in scheduled pipelines (teach mode): opens `url` in the " +
      "live browser; the user brings it to the list to read and press Continue; the LLM proposes a recipe from the page, " +
      "it is checked on the page (items outlined), and Continue saves it as the next version of `recipe` (by acronym): a new " +
      "recipe, titled `title`, reads the site of `url` from then on; an existing one only its own site.",
    sideEffect: false,
    llm: true,
    headed: true,
    llmOutput: true,
    saasSafe: false,
    input: z.object({
      recipe: RecipeAcronymSchema,
      title: z.string().trim().min(1).max(200).optional().describe("a new recipe's title, for people; default: made from its acronym"),
      url: z.url({ protocol: /^https?$/ }),
      params: z
        .record(z.string().regex(/^[a-z][a-zA-Z0-9]{0,39}$/), z.string().min(1).max(200))
        .default({})
        .describe('values in the list address that become params, e.g. { category: "net" }'),
      fields: z
        .array(z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/, "a name, e.g. due_date"))
        .min(1)
        .max(15)
        .default(["url", "title", "company", "location", "posted"]),
      hint: z.string().max(1000).optional().describe("what to read or avoid, for the LLM"),
    }),
    output: z.object({ recipe: z.string(), version: z.number().int().nullable(), url: z.string(), items: Items }),
  },
  {
    type: "browser.mapForm",
    description:
      "Opens an application form (a job's, a tender's, a grant's: following the page's Apply button when the form isn't " +
      "there) and reads every field, typing and attaching nothing. Proposes each value from the user's profile (Settings) " +
      "and writes free-text answers following `message`, about `about`; attaches the stored `document` to the form's file " +
      "field. Its output is the payload for browser.fillAndSubmit, which the user sees and edits at the gate: map, " +
      "then fillAndSubmit with url {{map.formUrl}}, both over the same items. A form it can't read (behind dialogs, " +
      "custom widgets, several pages) is browser.agent's.",
    sideEffect: false,
    llm: true,
    llmOutput: true,
    pageFields: ["formUrl"],
    saasSafe: false,
    input: z.object({
      url: z.url({ protocol: /^https?$/ }),
      headed: z.boolean().default(false).describe("watchable in the live view; one headed run at a time"),
      document: DocumentAcronym.optional().describe('the stored document for the form\'s file field (a CV, a company profile), by its acronym, e.g. "cv_main"'),
      cv: DocumentAcronym.optional().describe("the same as document, its older name (a CV / résumé field first)"),
      message: z.string().max(2000).optional().describe("how to write free-text answers (a message to the employer or buyer)"),
      about: z.record(z.string(), z.unknown()).optional().describe("what the form applies for (a call, an offer), for the answers"),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
    }),
    output: z.object({
      formUrl: z.string().describe("the address of the form, as the page has it"),
      fields: z.array(FormFieldSchema),
      files: z.array(FormFileSchema),
      submit: z.string().describe("the label of the form's final button"),
      notes: z.string().describe("fields left empty and why"),
    }),
  },
  {
    type: "browser.fillAndSubmit",
    description:
      "Fills an application form with exactly the approved fields and files and submits it, in the live browser. " +
      "Before typing it reads the form again: a field that changed, a new required field or another address pauses " +
      "the run for the user, and nothing is submitted. With stopBeforeSubmit it fills everything and the user presses " +
      "the final button.",
    sideEffect: true,
    targets: { url: "domain" },
    headed: true,
    saasSafe: false,
    input: z.object({
      url: z.url({ protocol: /^https?$/ }),
      fields: z.array(FormFieldSchema),
      files: z.array(FormFileSchema).default([]),
      stopBeforeSubmit: z.boolean().default(false).describe("fill, then the user submits in the live view"),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
    }),
    output: z.object({
      submitted: z.boolean().describe("the form was sent (by the step, or by the user when stopBeforeSubmit)"),
      url: z.string(),
      confirmation: z.string().describe("the page's text after sending"),
    }),
  },
  {
    type: "browser.download",
    description:
      "Downloads a file: the address itself, or what clicking `click` on that page downloads. It lands in quarantine " +
      "and is kept only when its size and its content (not its name) are an allowed type: PDF, images, Office " +
      "documents, text. Read-only.",
    sideEffect: false,
    headed: "input",
    saasSafe: false,
    input: z.object({
      url: z.url({ protocol: /^https?$/ }),
      click: Selector.optional().describe("the link or button that starts the download; default: the address is the file"),
      headed: z.boolean().default(false).describe("watchable in the live view; one headed run at a time"),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
    }),
    output: z.object({ artifactId: z.string(), filename: z.string(), mime: z.string(), size: z.number().int(), sha256: z.string() }),
  },
  {
    type: "browser.upload",
    description:
      "Puts one of the user's stored documents (`file`, from file.read) into the file field `field` on `url`, and presses " +
      "`submit` if given, in the live browser. Choosing a file uploads it on many sites: always behind a gate.",
    sideEffect: true,
    targets: { url: "domain" },
    headed: true,
    saasSafe: false,
    input: z.object({
      url: z.url({ protocol: /^https?$/ }),
      field: Selector.describe("the file input"),
      file: DocumentFileSchema.describe("a stored document, bound by content: file.read's output"),
      submit: Selector.optional().describe("a button to press once the file is chosen"),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
    }),
    output: z.object({ uploaded: z.boolean(), url: z.string(), confirmation: z.string() }),
  },
  {
    type: "file.read",
    description:
      "Reads the text of one of the user's stored documents (`document`, by its acronym, e.g. cv_main), of a file browser.download " +
      "kept (`artifact`), or of a data item's file of the pipeline's App (`file`: {{item.receipt}}): text files as " +
      "they are, PDFs' and Word documents' (.docx) text (an image: llm.extract's files). Its output also binds a document by content for " +
      "browser.upload.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      document: DocumentAcronym.optional(),
      artifact: z.uuid().optional().describe("a download's artifactId"),
      file: z.unknown().optional().describe("a data item's file field, e.g. {{item.receipt}}"),
      maxChars: z.number().int().min(100).max(100_000).default(20_000),
    }),
    output: z.object({
      filename: z.string(),
      mime: z.string(),
      sha256: z.string(),
      text: z.string(),
      truncated: z.boolean(),
      document: z.string().nullable(),
      documentFileId: z.string().nullable(),
      artifactId: z.string().nullable(),
    }),
  },
  {
    type: "file.keep",
    description:
      "Keeps an email's attachments (`message`, from `mailbox`), a file browser.download kept (`artifact`) or a photo or " +
      "file sent with a Telegram command (`telegram`: {{trigger.file}}; null keeps nothing) as files of the " +
      "pipeline's App, for `type`'s file or image `field`: checked by content (an image field takes only " +
      "images), at most `max`. `files` (and `first`) are their references, to put in that field of data.save's items, " +
      "which attaches them to the data item; kept files no data item takes go after a day. Nothing leaves Storm. A dry run " +
      "keeps nothing: `found` says how many it would.",
    sideEffect: false,
    saasSafe: true,
    input: z.object({
      type: z.string().regex(TYPE_NAME),
      field: z.string().min(1).max(200),
      message: EmailMessageSchema.optional(),
      mailbox: z.string().min(1).max(200).default("INBOX").describe("where the message is"),
      artifact: z.uuid().optional().describe("a download's artifactId"),
      telegram: TelegramFileSchema.nullable().optional().describe("a photo or file sent with a command: {{trigger.file}}"),
      max: z.number().int().min(1).max(10).default(5),
    }),
    output: z.object({
      files: z.array(FILE_REF_SCHEMA),
      first: FILE_REF_SCHEMA.nullable(),
      found: z.number().int(),
      skipped: z.array(z.object({ name: z.string(), reason: z.string() })),
    }),
  },
  {
    type: "browser.agent",
    description:
      "An LLM works the page towards `goal` (find the apply button and fill the form, read something) on a site " +
      "without a recipe, from the page's accessibility outline: navigate, click, type, select, tick, attach one of " +
      "`documents`, read. Only on the start address's site and the pipeline's allowed domains, at most `maxActions` " +
      "actions. It sends nothing: no submit button is pressed, nothing typed leaves the page, no file is picked. " +
      "Its recorded actions and final button are the payload of browser.submit, which the user sees at the gate: " +
      "browser.submit with url {{agent.url}}, and actions, files and submit from its output, over the same items. Keep " +
      "maxActions low.",
    sideEffect: false,
    llm: true,
    llmOutput: true,
    pageFields: ["url"],
    headed: "input",
    saasSafe: false,
    input: z.object({
      url: z.url({ protocol: /^https?$/ }),
      goal: z.string().min(1).max(2000).describe("what to do, e.g. find the application form and fill it from the user's profile"),
      headed: z.boolean().default(false).describe("watchable in the live view; one headed run at a time"),
      documents: z.array(DocumentAcronym).max(5).default([]).describe('stored documents it may attach, by acronym, e.g. ["cv_main"]'),
      message: z.string().max(2000).optional().describe("how to write free-text answers (a message to the employer or buyer)"),
      about: z.record(z.string(), z.unknown()).optional().describe("what the form applies for (a job, a call, an offer), for the answers"),
      maxActions: z.number().int().min(1).max(50).default(25),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
    }),
    output: z.object({
      url: z.string().describe("the start address, as given"),
      outcome: z.enum(["ready", "done"]).describe("ready: a form filled and its final button found; done: nothing to send"),
      answer: z.string().describe("what it found or did"),
      actions: z.array(AgentActionSchema),
      files: z.array(FormFileSchema),
      submit: ElementTargetSchema.nullable().describe("the final button (ready)"),
      pageUrl: z.string().describe("where it ended"),
      notes: z.string(),
    }),
  },
  {
    type: "browser.submit",
    description:
      "Repeats an approved browser.agent run exactly, without an LLM, in the live browser, and presses its final " +
      "button. An element that is no longer there, or a page off the allowed sites, pauses the run for the user with " +
      "nothing sent. With stopBeforeSubmit the user presses the final button.",
    sideEffect: true,
    targets: { url: "domain" },
    headed: true,
    saasSafe: false,
    input: z.object({
      url: z.url({ protocol: /^https?$/ }),
      actions: z.array(AgentActionSchema).max(100),
      files: z.array(FormFileSchema).default([]),
      submit: ElementTargetSchema,
      stopBeforeSubmit: z.boolean().default(false).describe("fill, then the user submits in the live view"),
      timeoutSeconds: z.number().int().min(5).max(120).default(30),
    }),
    output: z.object({
      submitted: z.boolean().describe("the form was sent (by the step, or by the user when stopBeforeSubmit)"),
      url: z.string(),
      confirmation: z.string().describe("the page's text after sending"),
    }),
  },
];

export const defaultCatalog = (): StepCatalog => new StepCatalog(CORE_STEPS);
