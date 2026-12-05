import { Document, isMap, isScalar, isSeq, LineCounter, parseAllDocuments, parseDocument, type Pair, type YAMLMap } from "yaml";
import { z } from "zod";
import { AcronymSchema, titleFromName, type AppIssue } from "./app";
import { lineAt, plainIssues } from "./app-source";
import { type BundleDocument } from "./bundle";
import { ExampleNeedSchema, type ExampleNeed } from "./examples";
import { acronymFromTitle } from "./storm-signature";

/**
 * An App and its pipelines as one YAML file: `app:` (its title, acronym, description, icon, slots and what to set up
 * first), its `types:` and `pages:`, and its `pipelines:` by a key of the file's own. It is a file format only: an import
 * reads it as the App and the pipelines Storm keeps apart, each key replaced by the pipeline's title, and an export
 * writes it back.
 *
 *   app: { title: Lockbox, setup: [...] }
 *   types: ...
 *   pages:
 *     - view: Bundle
 *       actions: [{ label: Sync, run: sync }]
 *   pipelines:
 *     sync: { title: Sync, trigger: ..., steps: [...] }   # saved as "Lockbox · Sync"
 *
 * M74-T2c1: the App's acronym is written into its document (the file's, else made from its title) and each pipeline's
 * `app:` is it. `name:` and `fullName:` are read as `title:` and `fullTitle:` until T2d. M74-T2c2: a pipeline's key is
 * its acronym (`compare-favorites` read as `compare_favorites`), and what the file names a pipeline by (a button's
 * `run:`, run.finished's and flow.later's `pipeline`) is its key.
 */

const JOIN = " · ";
/** What moves under `app:`; the rest of an App's YAML stays at the top of the file. */
const APP_KEYS = new Set(["name", "title", "acronym", "description", "icon", "needs"]);
const PIPELINE_KEY = /^[a-z][A-Za-z0-9_-]{0,63}$/;
const PIPELINE_TITLE = z.string().trim().min(1).max(100);

/** M74-T2c1: `name:`/`fullName:` read as `title:`/`fullTitle:`. */
function titlesFromNames(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const { fullName, ...rest } = titleFromName(value) as Record<string, unknown>;
  return fullName === undefined || "fullTitle" in rest
    ? { ...rest, ...(fullName === undefined ? {} : { fullName }) }
    : { ...rest, fullTitle: fullName };
}

const PackagePipelineSchema = z.preprocess(
  titlesFromNames,
  z
    .looseObject({
      title: PIPELINE_TITLE.optional(),
      /** The title it is saved under when that isn't "<App> · <title>": a pipeline exported as it is. */
      fullTitle: PIPELINE_TITLE.optional(),
    })
    .refine((p) => (p.title === undefined) !== (p.fullTitle === undefined), "a pipeline has a title")
    .refine((p) => !("app" in p), "a pipeline here belongs to this App: leave out its app"),
);

const AppPackageSchema = z
  .object({
    // The other fields are the App's own, checked as an App.
    app: z.preprocess(
      titleFromName,
      z.looseObject({
        title: z.string().trim().min(1),
        acronym: AcronymSchema.optional(),
        /** What to set up before its pipelines can run: the checklist on its page. */
        setup: z.array(ExampleNeedSchema).max(10).optional(),
        /** What the gallery says of it; default: its description. */
        summary: z.string().trim().min(1).max(300).optional(),
        /** First in the gallery: needs nothing set up. */
        starter: z.boolean().optional(),
      }),
    ),
    types: z.unknown(),
    pages: z.unknown().optional(),
    /** M66: other Apps' types it reads; checked as the App's own. */
    uses: z.unknown().optional(),
    pipelines: z
      .record(z.string().regex(PIPELINE_KEY, 'a key, e.g. "sync": a small letter, then letters and digits'), PackagePipelineSchema)
      .optional(),
  })
  .strict();

export interface AppPackage {
  /** The App's title, as it has it in the file. */
  name: string;
  /** M74-T2c1: the App's acronym, as written into its document (a copy's, when given). */
  acronym: string;
  /** The App, then its pipelines, as an import of separate documents would have them. */
  documents: BundleDocument[];
  setup: ExampleNeed[] | null;
  errors: AppIssue[];
}

/** One document whose top has `app:` as a map: a pipeline's `app:` is the acronym of one. */
export function isAppPackage(text: string): boolean {
  const documents = parseAllDocuments(text);
  if (!Array.isArray(documents) || documents.length !== 1 || documents[0].errors.length > 0) return false;
  const root = documents[0].contents;
  return isMap(root) && isMap(root.get("app", true));
}

/**
 * The file as Storm's App and pipelines; `appName` and `appAcronym`: under this title and acronym instead (a copy; the
 * acronym, when left out, made from the title).
 */
export function readAppPackage(text: string, appName?: string, appAcronym?: string): AppPackage {
  const lines = new LineCounter();
  const original = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  const checked = AppPackageSchema.safeParse(original.toJS());
  if (!checked.success) {
    const errors = plainIssues(checked.error.issues).map(({ path, message }) => ({
      path: path.join("."),
      message,
      line: lineAt(original, lines, path),
    }));
    return { name: "", acronym: "", documents: [], setup: null, errors };
  }
  const name = appName ?? checked.data.app.title;
  const acronym = appAcronym ?? (appName === undefined ? checked.data.app.acronym : undefined) ?? acronymFromTitle(name) ?? "app";
  const pipelines = Object.entries(checked.data.pipelines ?? {});
  const names = new Map(pipelines.map(([key, p]) => [key, p.fullTitle ?? `${name}${JOIN}${p.title}`]));
  // M74-T2c2: each pipeline's acronym, as written, else made from its key: what the file's references to it become.
  const acronyms = new Map(pipelines.map(([key, p]) => [key, typeof p.acronym === "string" ? p.acronym : (acronymFromTitle(key) ?? "pipeline")]));

  const flat = parseDocument(text);
  const root = flat.contents as YAMLMap;
  const head = root.get("app", true) as unknown as YAMLMap;
  const written = root.get("pipelines", true);
  renameKey(head, "name", "title");
  head.set("title", name);
  setAfter(flat, head, "acronym", acronym, "title");
  head.delete("setup");
  head.delete("starter");
  head.delete("summary");
  keepFirstComment(root.items[0], head.items[0]);
  root.items = [...head.items, ...root.items.filter((pair) => !["app", "pipelines"].includes(keyOfPair(pair)))];
  renameButtons(root, acronyms);

  const documents: BundleDocument[] = [
    {
      kind: "app",
      name,
      source: flat.toString({ lineWidth: 0 }),
      line: 1,
      lineOf: (path) => {
        const parts = path.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part));
        return lineAt(original, lines, APP_KEYS.has(String(parts[0])) ? ["app", ...parts] : parts);
      },
    },
  ];
  for (const pair of isMap(written) ? written.items : []) {
    const key = keyOfPair(pair);
    const node = pair.value as YAMLMap;
    for (const old of ["name", "fullName", "title", "fullTitle", "acronym"]) node.delete(old);
    const document = new Document();
    document.contents = node;
    node.items.unshift(document.createPair("title", names.get(key)), document.createPair("acronym", acronyms.get(key)), document.createPair("app", acronym));
    renameReferences(node, acronyms);
    const line = lineAt(original, lines, ["pipelines", key]) ?? 1;
    documents.push({ kind: "pipeline", key, name: names.get(key), source: document.toString({ lineWidth: 0 }), line, lineOf: () => line });
  }
  return { name: checked.data.app.title, acronym, documents, setup: checked.data.app.setup ?? null, errors: [] };
}

/** An App's YAML and its pipelines' as one file: what `readAppPackage` reads back as they are. */
export function toAppPackage(appSource: string, pipelineSources: string[], setup?: ExampleNeed[] | null): string {
  const document = parseDocument(appSource);
  const root = document.contents as YAMLMap;
  renameKey(root, "name", "title");
  const appName = String(root.get("title"));
  const prefix = `${appName}${JOIN}`;
  const used = new Set<string>();
  const parsed = pipelineSources.map((source) => {
    const node = parseDocument(source).contents as YAMLMap;
    renameKey(node, "name", "title");
    const fullName = String(node.get("title"));
    const short = fullName.startsWith(prefix) ? fullName.slice(prefix.length) : null;
    // M74-T2c2: keyed by its acronym, what the App's references name it by.
    const acronym = node.get("acronym");
    const key = typeof acronym === "string" && !used.has(acronym) ? acronym : pipelineKey(short ?? fullName, used);
    used.add(key);
    return { node, fullName, short, acronym: typeof acronym === "string" ? acronym : null, key };
  });
  const keys = new Map(parsed.flatMap((p) => (p.acronym ? [[p.acronym, p.key] as const] : [])));

  const app = document.createNode({}) as YAMLMap;
  app.items = root.items.filter((pair) => APP_KEYS.has(keyOfPair(pair)));
  const rest = root.items.filter((pair) => !APP_KEYS.has(keyOfPair(pair)));
  if (setup?.length) app.set("setup", document.createNode(setup));
  renameButtons(root, keys);

  const pipelines = document.createNode({}) as YAMLMap;
  for (const { node, fullName, short, acronym, key } of parsed) {
    node.delete("title");
    node.delete("app");
    if (key === acronym) node.delete("acronym");
    node.items.unshift(short ? document.createPair("title", short) : document.createPair("fullTitle", fullName));
    renameReferences(node, keys);
    pipelines.items.push(document.createPair(key, node));
  }
  const appPair = document.createPair("app", app);
  keepFirstComment(app.items[0], appPair);
  root.items = [appPair, ...rest, ...(parsed.length > 0 ? [document.createPair("pipelines", pipelines)] : [])];
  return document.toString({ lineWidth: 0 });
}

/** M74-T2c1: an old key (`name:`) under its new one (`title:`), where it is; nothing when the new one is there. */
function renameKey(map: YAMLMap, from: string, to: string): void {
  if (map.has(to)) return;
  const pair = map.items.find((p) => keyOfPair(p) === from);
  if (pair && isScalar(pair.key)) pair.key.value = to;
}

/** A key set where it is, or added after `after` (else first). */
function setAfter(document: Document, map: YAMLMap, key: string, value: string, after: string): void {
  if (map.has(key)) {
    map.set(key, value);
    return;
  }
  const at = map.items.findIndex((p) => keyOfPair(p) === after);
  map.items.splice(at + 1, 0, document.createPair(key, value));
}

function keyOfPair(pair: Pair): string {
  return isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
}

/** The comment above the file's first key stays above the first key after the move. */
function keepFirstComment(from: Pair | undefined, to: Pair | undefined): void {
  if (!from || !to || !isScalar(from.key) || !isScalar(to.key) || !from.key.commentBefore) return;
  to.key.commentBefore = from.key.commentBefore;
  from.key.commentBefore = undefined;
}

function rename(map: unknown, key: string, names: Map<string, string | undefined>): void {
  if (!isMap(map)) return;
  const value = map.get(key, true);
  const to = isScalar(value) && typeof value.value === "string" ? names.get(value.value) : undefined;
  if (to && isScalar(value)) value.value = to;
}

/** Each page's buttons: `run:`. */
function renameButtons(root: YAMLMap, names: Map<string, string | undefined>): void {
  const pages = root.get("pages", true);
  if (!isSeq(pages)) return;
  for (const page of pages.items) {
    const actions = isMap(page) ? page.get("actions", true) : null;
    if (isSeq(actions)) for (const action of actions.items) rename(action, "run", names);
  }
}

/** A pipeline's trigger on another (run.finished) and its flow.later steps. */
function renameReferences(node: YAMLMap, names: Map<string, string | undefined>): void {
  const trigger = node.get("trigger", true);
  if (isMap(trigger) && trigger.get("on") === "run.finished") rename(trigger, "pipeline", names);
  const steps = node.get("steps", true);
  if (!isSeq(steps)) return;
  for (const step of steps.items) if (isMap(step) && step.get("type") === "flow.later") rename(step.get("with", true), "pipeline", names);
}

/** "Disk prices" → diskPrices, one the file doesn't use yet. */
function pipelineKey(name: string, used: Set<string>): string {
  const words = name.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const joined =
    words
      .map((word, i) => (i === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1)))
      .join("")
      .slice(0, 36) || "pipeline";
  const base = /^[a-z]/.test(joined) ? joined : `p${joined}`;
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}${n}`;
  used.add(key);
  return key;
}
