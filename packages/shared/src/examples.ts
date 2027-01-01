import { isMap, isScalar, isSeq, parse } from "yaml";
import { z } from "zod";
import { appAcronym, readPipelineRef } from "./app";
import { APP_CATEGORY_MAX } from "./app-category";
import { editAppSource } from "./app-source";
import { acronymFromTitle, freeAcronym } from "./storm-signature";
import { type BundleDocument } from "./bundle";

/**
 * M40: the examples on the Apps page (examples/apps): an App with the pipelines that fill it in one file, installed
 * together, and what has to be set up before its pipelines can run.
 */

/** M50: no `credential` need: an example's credentials are its App's and pipelines' slots, chosen when it is installed. */
export const EXAMPLE_NEED_KINDS = ["email", "google-calendar", "telegram", "llm", "recipe", "entities"] as const;
export type ExampleNeedKind = (typeof EXAMPLE_NEED_KINDS)[number];

export const ExampleNeedSchema = z
  .object({
    kind: z.enum(EXAMPLE_NEED_KINDS),
    /** credential, recipe: which one. */
    name: z.string().min(1).max(100).optional(),
    /** entities: of which type (of the App). */
    type: z.string().min(1).max(60).optional(),
    label: z.string().min(1).max(200),
  })
  .strict()
  .refine((n) => n.kind !== "recipe" || n.name, "a recipe need names it")
  .refine((n) => n.kind !== "entities" || n.type, "an entities need names its type");
export type ExampleNeed = z.infer<typeof ExampleNeedSchema>;

export const ExampleSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
    name: z.string().min(1).max(60),
    description: z.string().min(1).max(300),
    /** Row 54: its App's category, the group it is shown in; null: none. */
    category: z.string().trim().min(1).max(APP_CATEGORY_MAX).nullable().default(null),
    /** First in the gallery: needs nothing set up. */
    starter: z.boolean().default(false),
    needs: z.array(ExampleNeedSchema).max(10),
    /** Its file, as written: what is installed. */
    text: z.string().min(1),
  })
  .strict();
export type Example = z.output<typeof ExampleSchema>;

/** M40-T2: what is set up, for the examples' needs: the server's (email, Telegram, the LLM) and the user's. */
export interface SetupView {
  /** Set up, and the last time mail was read it worked. */
  email: boolean;
  /** Set up, but the last time mail was read it failed (a password Gmail no longer takes): why. */
  emailProblem: string | null;
  googleCalendar: boolean;
  telegram: boolean;
  llm: boolean;
  credentials: string[];
  recipes: string[];
}

/** M40-T3: what is left before an App works: its needs, then trying and switching on its pipelines. */
export interface ChecklistView {
  /** The example it was installed from; null for one made in the chat or by hand (M67-T7). */
  example: string | null;
  items: { label: string; done: boolean; /** Where it is done. */ link: string | null; /** Said when there is no link. */ note?: string }[];
  done: boolean;
}

/** M40-T2: is this need met by what is set up? `entities`: how many of its type the App has. */
export function needMet(need: ExampleNeed, setup: SetupView, entities = 0): boolean {
  switch (need.kind) {
    case "email":
      return setup.email;
    case "google-calendar":
      return setup.googleCalendar;
    case "telegram":
      return setup.telegram;
    case "llm":
      return setup.llm;
    case "recipe":
      return setup.recipes.includes(need.name!);
    case "entities":
      return entities > 0;
  }
}

/** One App's file as an example: `id` is the file's name. */
function readExample(id: string, text: string): Example {
  const { app } = parse(text) as {
    app: { title?: string; name?: string; description?: string; category?: string; summary?: string; starter?: boolean; setup?: ExampleNeed[] };
  };
  return ExampleSchema.parse({
    id,
    name: app.title ?? app.name,
    description: app.summary ?? app.description,
    category: app.category ?? null,
    starter: app.starter ?? false,
    needs: app.setup ?? [],
    text,
  });
}

/** The App files by id, as examples: the starter first, then by name. */
export function readExamples(files: Record<string, string>): Example[] {
  return Object.entries(files)
    .map(([id, text]) => readExample(id, text))
    .sort((a, b) => Number(b.starter) - Number(a.starter) || a.name.localeCompare(b.name));
}

/** The name, or the first of its numbered ones not used yet. */
export function freeName(name: string, used: string[], numbered: (n: number) => string): string {
  if (!used.includes(name)) return name;
  let n = 2;
  while (used.includes(numbered(n))) n++;
  return numbered(n);
}

/**
 * M40-T2: an example installed again: its App under a title not taken yet ("Bills 2"; M74-T2c3: its pipelines keep
 * theirs, titles may repeat), the comments kept. M74-T2c1: the App under an
 * acronym not taken yet either (`appAcronyms`: the user's; "bills_2"), written into its text, and its pipelines' `app:`
 * with it. M74-T2c2: a reference to one of its pipelines as `app/pipeline` (a button's `run:`, run.finished's and
 * flow.later's `pipeline`) names the new App; the pipelines' acronyms are made free by `freePipelineAcronyms`. Installed
 * the first time, the documents are as they are. M74-T3: `acronym`, the one the user chose for the copy's App instead.
 */
export function freeNames(documents: BundleDocument[], taken: { apps: string[]; appAcronyms?: string[] }, acronym?: string): string[] {
  const apps = new Map<string, string>();
  const acronyms = new Map<string, string>();
  for (const document of documents) {
    if (!document.name) continue;
    const name = document.name;
    if (document.kind === "app") {
      apps.set(
        name,
        freeName(name, taken.apps, (n) => `${name} ${n}`),
      );
      const written = acronymOf(document.source, name);
      acronyms.set(written, acronym ?? freeAcronym(written, new Set(taken.appAcronyms ?? [])));
    }
  }
  const renamed = (map: Map<string, string>) => (value: unknown) =>
    typeof value === "string" && map.has(value) && map.get(value) !== value ? map.get(value)! : null;
  // M74-T2c2: `app/pipeline` of the App copied, under the copy's acronym.
  const refs = (value: unknown) => {
    const ref = typeof value === "string" ? readPipelineRef(value) : null;
    const to = ref?.app ? acronyms.get(ref.app) : undefined;
    return ref && to && to !== ref.app ? `${to}/${ref.acronym}` : null;
  };

  return documents.map((document) => {
    const changes = [...apps, ...acronyms].some(([from, to]) => from !== to);
    if (!changes) return document.source;
    return editAppSource(document.source, (doc) => {
      const set = (node: unknown, key: string, rename: (value: unknown) => string | null) => {
        if (!isMap(node)) return;
        const value = node.get(key, true);
        const to = isScalar(value) ? rename(value.value) : null;
        if (to && isScalar(value)) value.value = to;
      };
      const root = doc.contents;
      if (document.kind === "app") set(root, "title", renamed(apps));
      if (document.kind === "pipeline") {
        set(root, "app", renamed(acronyms));
        if (isMap(root)) {
          const trigger = root.get("trigger", true);
          if (isMap(trigger) && trigger.get("on") === "run.finished") set(trigger, "pipeline", refs);
          const steps = root.get("steps", true);
          if (isSeq(steps))
            for (const step of steps.items)
              if (isMap(step) && step.get("type") === "flow.later") set(step.get("with", true), "pipeline", refs);
        }
      }
      if (document.kind === "app" && isMap(root)) {
        const [, to] = [...acronyms][0] ?? [];
        if (to) {
          if (root.has("acronym")) root.set("acronym", to);
          else
            root.items.splice(
              root.items.findIndex((p) => isScalar(p.key) && p.key.value === "title") + 1,
              0,
              doc.createPair("acronym", to),
            );
        }
        const pages = root.get("pages", true);
        if (isSeq(pages)) {
          for (const page of pages.items) {
            const actions = isMap(page) ? page.get("actions", true) : null;
            if (isSeq(actions)) for (const action of actions.items) set(action, "run", refs);
          }
        }
      }
    });
  });
}

/**
 * M74-T2c2: the pipelines of a file as they are saved: a pipeline's acronym is free among all of the user's (`taken`),
 * so each one the file writes keeps it when it is free, else gets a free one ("sync_2"); one that replaces a pipeline
 * there is keeps it (`kept`, M74-T2c3: "<its App's acronym, empty for none>/<its acronym>", as that pipeline has them). What the file names them by (a button's `run:`,
 * run.finished's and flow.later's `pipeline`, bare or `app/pipeline`) follows. Unchanged documents are as they are.
 */
export function freePipelineAcronyms(documents: BundleDocument[], taken: readonly string[], kept: ReadonlySet<string> = new Set()): string[] {
  // One kept is taken by the pipeline it replaces: still taken for every other.
  const used = new Set<string>();
  const others = new Set(taken);
  return renamePipelines(documents, (acronym, scope) => {
    // Kept once: another of the file asking for the same gets a free one, so no two of a file share one.
    const keep = kept.has(`${scope}/${acronym}`) && !used.has(acronym) ? acronym : null;
    const to = keep ?? freeAcronym(acronym, new Set([...others, ...used]));
    used.add(to);
    return to;
  });
}

/**
 * Row 50: an example's pipelines under the acronyms they have in the App installed from it (`to`, by the acronym the
 * example writes), what names them following; one not in `to` keeps its own. Unchanged documents are as they are.
 */
export function pipelineAcronymsAs(documents: BundleDocument[], to: ReadonlyMap<string, string>): string[] {
  return renamePipelines(documents, (acronym) => to.get(acronym) ?? acronym);
}

/** Each pipeline of the file under the acronym `pick` gives it (by the one it writes, or its title proposes). */
function renamePipelines(documents: BundleDocument[], pick: (acronym: string, scope: string) => string): string[] {
  // "<App acronym, empty for none>/<acronym as written>" → its acronym as saved.
  const moved = new Map<string, string>();
  const written = documents.map((document) => {
    if (document.kind !== "pipeline") return null;
    const parsed = parse(document.source) as { acronym?: unknown; app?: unknown; title?: unknown; name?: unknown } | null;
    // One that leaves it out has the one its title proposes: what references to it name.
    const title = parsed?.title ?? parsed?.name;
    const acronym = typeof parsed?.acronym === "string" ? parsed.acronym : typeof title === "string" ? acronymFromTitle(title) : null;
    const scope = typeof parsed?.app === "string" ? parsed.app : "";
    if (acronym === null) return null;
    const to = pick(acronym, scope);
    moved.set(`${scope}/${acronym}`, to);
    return to;
  });
  const changed = written.some((to, i) => to !== null && to !== (parse(documents[i].source) as { acronym?: unknown } | null)?.acronym);
  if (!changed) return documents.map((document) => document.source);

  return documents.map((document, i) => {
    const parsed = parse(document.source) as { acronym?: unknown; app?: unknown; title?: unknown; name?: unknown } | null;
    let scope = "";
    const title = parsed?.title ?? parsed?.name;
    if (document.kind === "app") scope = acronymOf(document.source, typeof title === "string" ? title : "");
    else if (typeof parsed?.app === "string") scope = parsed.app;
    const rename = (value: unknown): string | null => {
      const ref = typeof value === "string" ? readPipelineRef(value) : null;
      if (!ref) return null;
      if (ref.app !== null) {
        const to = moved.get(`${ref.app}/${ref.acronym}`);
        return to && to !== ref.acronym ? `${ref.app}/${to}` : null;
      }
      const to = moved.get(`${scope}/${ref.acronym}`) ?? (scope === "" ? undefined : moved.get(`/${ref.acronym}`));
      return to && to !== ref.acronym ? to : null;
    };
    const to = written[i];
    const refs = document.kind === "app" ? buttonRunsOf(parsed) : pipelineRefsOf(parsed);
    const ownChanged = to !== null && to !== parsed?.acronym;
    if (!ownChanged && !refs.some((ref) => rename(ref) !== null)) return document.source;
    return editAppSource(document.source, (doc) => {
      const root = doc.contents;
      if (!isMap(root)) return;
      const set = (node: unknown, key: string) => {
        if (!isMap(node)) return;
        const value = node.get(key, true);
        const next = isScalar(value) ? rename(value.value) : null;
        if (next && isScalar(value)) value.value = next;
      };
      if (ownChanged && to !== null) {
        if (root.has("acronym")) root.set("acronym", to);
        else root.items.splice(root.items.findIndex((p) => isScalar(p.key) && p.key.value === "title") + 1, 0, doc.createPair("acronym", to));
      }
      if (document.kind === "app") {
        const pages = root.get("pages", true);
        if (isSeq(pages))
          for (const page of pages.items) {
            const actions = isMap(page) ? page.get("actions", true) : null;
            if (isSeq(actions)) for (const action of actions.items) set(action, "run");
          }
        return;
      }
      const trigger = root.get("trigger", true);
      if (isMap(trigger) && trigger.get("on") === "run.finished") set(trigger, "pipeline");
      const steps = root.get("steps", true);
      if (isSeq(steps)) for (const step of steps.items) if (isMap(step) && step.get("type") === "flow.later") set(step.get("with", true), "pipeline");
    });
  });
}

/** An App document's buttons' `run:`, as written. */
function buttonRunsOf(parsed: unknown): unknown[] {
  const pages = (parsed as { pages?: unknown } | null)?.pages;
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((page: unknown) => {
    const actions = (page as { actions?: unknown } | null)?.actions;
    return Array.isArray(actions) ? actions.map((action: unknown) => (action as { run?: unknown } | null)?.run) : [];
  });
}

/** A pipeline document's run.finished and flow.later `pipeline`, as written. */
function pipelineRefsOf(parsed: unknown): unknown[] {
  const { trigger, steps } = (parsed ?? {}) as { trigger?: { on?: unknown; pipeline?: unknown }; steps?: unknown };
  const fromTrigger = trigger?.on === "run.finished" ? [trigger.pipeline] : [];
  const fromSteps = Array.isArray(steps)
    ? steps.flatMap((step: unknown) => {
        const s = step as { type?: unknown; with?: { pipeline?: unknown } } | null;
        return s?.type === "flow.later" ? [s.with?.pipeline] : [];
      })
    : [];
  return [...fromTrigger, ...fromSteps];
}

/** An App document's acronym: as written, else made from its title. */
function acronymOf(source: string, title: string): string {
  const parsed = parse(source) as { acronym?: unknown } | null;
  return typeof parsed?.acronym === "string" ? parsed.acronym : appAcronym({ title });
}
