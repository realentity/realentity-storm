import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { acronymFromTitle } from "@realentity/storm-shared";
import { parse } from "yaml";

/**
 * M73-T7: the builder's recorded answers (apps/api/evals/recordings.json, recorded from paid runs and judged on every
 * change by builder-recordings.spec.ts), replayed in the browser, each where its case says it:
 * - an example App's description in a new chat: said back as the plan of the App it recorded (a vague one asked about
 *   first, then planned from the answers); agreed, that App and its pipelines proposed as recorded. Each replay gets
 *   acronyms of its own (`<recorded>_<tag>`): the browser tests' user has the gallery's Apps already;
 * - a change asked in an installed App's chat: the App and the pipelines it changed, as recorded, written again over
 *   the App's own (its acronyms as the chat shows them, a pipeline matched by its title);
 * - a change asked in a pipeline's chat: the pipeline as recorded, written again over it.
 * The places that name a pipeline (a button's run, a flow.later's pipeline) follow its acronym.
 */

const EVALS = resolve(__dirname, "../../api/evals");

type Part = Record<string, unknown>;

interface Recorded {
  /** The case's name. */
  name: string;
  /** Where it is said: a new chat, an installed App's (`about`), a pipeline's (`current`). */
  where: "new" | "about" | "current";
  /** A vague description is asked about first; these answers get its plan. */
  answers?: string;
  /** The example file the case installs (`about`), or the fixture it starts from (`current`). */
  file?: string;
  app: Part | null;
  pipelines: Part[];
  cannot: string[];
}

interface Case {
  name: string;
  file?: string | null;
  description: string;
  asksFirst?: boolean;
  answers?: string;
  installed?: { file: string; without?: string[] };
  about?: boolean;
  current?: string;
  editor?: unknown;
  pipeline?: string;
}

/** M7-T3's edit, which the eval keeps in its code (apps/api/evals/builder.eval.ts' loadCases). */
const CODE_CASES: Case[] = [
  {
    name: "edit: check every 30 minutes (M7-T3)",
    file: null,
    current: "recruiter-replies.yaml",
    description: "Check every 30 minutes instead.",
  },
];

let loaded: Map<string, Recorded> | null = null;

/** The replayable recordings, by the description their case says. */
function recordings(): Map<string, Recorded> {
  if (loaded) return loaded;
  const read = (file: string) => JSON.parse(readFileSync(resolve(EVALS, file), "utf8")) as Case[];
  const cases = [...read("builder-cases.json"), ...read("builder-conversations.json"), ...CODE_CASES];
  const runs = JSON.parse(readFileSync(resolve(EVALS, "recordings.json"), "utf8")) as {
    name: string;
    turns: { proposal: string | null; appProposal: { source: string; pipelines: string[] } | null; brief: { cannot?: string[] } | null }[];
  }[];
  loaded = new Map();
  for (const c of cases) {
    const run = runs.find((r) => r.name === c.name);
    if (!run) continue;
    const cannot = run.turns.find((t) => t.brief)?.brief?.cannot ?? [];
    const app = run.turns.findLast((t) => t.appProposal)?.appProposal;
    const pipeline = run.turns.findLast((t) => t.proposal)?.proposal;
    // Not replayed: a change made in the designer as well (the editor's draft), a pipeline added to an App the chat
    // isn't about (it looks the App up among the user's, of which the tests' user has many alike).
    if (c.editor || c.pipeline) continue;
    if (c.about && c.installed && app) {
      loaded.set(c.description, {
        name: c.name,
        where: "about",
        file: c.installed.file,
        app: parse(app.source) as Part,
        pipelines: app.pipelines.map((p) => parse(p) as Part),
        cannot,
      });
    } else if (c.current && pipeline) {
      loaded.set(c.description, {
        name: c.name,
        where: "current",
        file: c.current,
        app: null,
        pipelines: [parse(pipeline) as Part],
        cannot,
      });
    } else if (c.file?.startsWith("apps/") && !c.installed && app) {
      loaded.set(c.description, {
        name: c.name,
        where: "new",
        ...(c.asksFirst && c.answers ? { answers: c.answers } : {}),
        app: parse(app.source) as Part,
        pipelines: app.pipelines.map((p) => parse(p) as Part),
        cannot,
      });
    }
  }
  return loaded;
}

/** A recorded case a test can replay: its name, what it says, where, and what was recorded. */
export interface Replay {
  name: string;
  description: string;
  where: Recorded["where"];
  answers?: string;
  file?: string;
  recorded: { title: string | null; pipelines: { title: string }[]; app: Part | null; parts: Part[] };
}

export function replayable(where: Recorded["where"] = "new"): Replay[] {
  return [...recordings()]
    .filter(([, r]) => r.where === where)
    .map(([description, r]) => ({
      name: r.name,
      description,
      where: r.where,
      ...(r.answers ? { answers: r.answers } : {}),
      ...(r.file ? { file: r.file } : {}),
      recorded: {
        title: r.app ? String(r.app.title) : null,
        pipelines: r.pipelines.map((p) => ({ title: String(p.title) })),
        app: r.app,
        parts: r.pipelines,
      },
    }));
}

const acronymOf = (p: Part) => (typeof p.acronym === "string" ? p.acronym : acronymFromTitle(String(p.title)))!;

/** The recorded parts with the acronyms they are written with now: the App's `app`, each pipeline's from `pipelines`. */
function renamed(recorded: Recorded, app: string | null, pipelines: Map<string, string>): { app: Part | null; pipelines: Part[] } {
  const oldApp = recorded.app ? acronymOf(recorded.app) : null;
  // A pipeline named where one is: a button's run, a flow.later's pipeline, a trigger's.
  const rename = (value: unknown, key = ""): unknown => {
    if (Array.isArray(value)) return value.map((v) => rename(v));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rename(v, k)]));
    if ((key === "run" || key === "pipeline") && typeof value === "string") return pipelines.get(value) ?? value;
    return value;
  };
  return {
    app: recorded.app && app ? { ...(rename(recorded.app) as Part), acronym: app } : null,
    pipelines: recorded.pipelines.map((p) => ({
      ...(rename(p) as Part),
      acronym: pipelines.get(acronymOf(p)) ?? acronymOf(p),
      ...(app && p.app === oldApp ? { app } : {}),
    })),
  };
}

/** A new App's replay: the recorded acronyms with its tag. */
function tagged(recorded: Recorded, tag: string) {
  const app = `${acronymOf(recorded.app!)}_${tag}`;
  return { acronym: app, ...renamed(recorded, app, new Map(recorded.pipelines.map((p) => [acronymOf(p), `${acronymOf(p)}_${tag}`]))) };
}

/** The recorded description of a new chat a message says (or, for a vague one, the answers it gives), if any. */
function described(text: string, by: "description" | "answers" = "description"): string | undefined {
  return [...recordings()].find(
    ([description, r]) => r.where === "new" && (by === "answers" ? !!r.answers && text.includes(r.answers) : text.includes(description)),
  )?.[0];
}

/** Each new chat's description's tag, given when its plan is said: the proposal after it uses the same acronyms. */
const tags = new Map<string, string>();

/** A vague recorded description said: a question back, as the model asked one. */
export function replayedQuestion(text: string): string | null {
  const said = described(text);
  return said && recordings().get(said)!.answers
    ? "What should each one have, how do you add them, and what should happen on its own?"
    : null;
}

/** A recorded App's description said (a vague one's answers): its plan, as the model said it back. */
export function replayedPlan(text: string): Record<string, unknown> | null {
  const answered = described(text, "answers");
  const said = answered ?? described(text);
  if (!said || (!answered && recordings().get(said)!.answers)) return null;
  const recorded = recordings().get(said)!;
  const tag = `r${(Date.now() % 46_656).toString(36)}${Math.floor(Math.random() * 36).toString(36)}`;
  tags.set(said, tag);
  const { app, pipelines, acronym } = tagged(recorded, tag);
  const types = Object.entries((app!.types ?? {}) as Record<string, { fields?: Record<string, unknown> }>).map(([name, type]) => ({
    acronym: name,
    title: name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
    about: `a ${name.replace(/_/g, " ")}`,
    fields: Object.keys(type.fields ?? {}).slice(0, 30),
  }));
  return {
    summary: (typeof app!.description === "string" ? app!.description : recorded.name).slice(0, 500),
    app: { acronym, title: String(app!.title), types },
    pipelines: pipelines.map((p) => ({
      acronym: String(p.acronym),
      title: String(p.title),
      trigger: JSON.stringify(p.trigger ?? "by hand").slice(0, 200),
      does: String(p.description ?? p.title).slice(0, 600),
    })),
    setup: [],
    cannot: recorded.cannot,
  };
}

type CreatePart = { summary: string; kind: "app" | "pipeline"; changes: string | null; part: Part };

/** Agreed after a recorded App's plan: the App and its pipelines, as recorded, each written whole. */
export function replayedParts(texts: string[]): CreatePart[] | null {
  const said = texts.map((t) => described(t) ?? described(t, "answers")).findLast((d) => d !== undefined && tags.has(d));
  if (!said) return null;
  const recorded = recordings().get(said)!;
  const { app, pipelines } = tagged(recorded, tags.get(said)!);
  const summary = typeof app!.description === "string" ? app!.description : recorded.name;
  return [
    { summary, kind: "app", changes: null, part: app! },
    ...pipelines.map((part) => ({ summary, kind: "pipeline" as const, changes: null, part })),
  ];
}

/**
 * A change asked as a recorded case asked it, in the chat of the App it installed (`<current_app>` in the texts) or of
 * the pipeline it started from (`<current_pipeline>`): the parts it changed, written again over the ones there.
 */
export function replayedChange(said: string, texts: string[]): CreatePart[] | null {
  const recorded = [...recordings()].find(([description, r]) => r.where !== "new" && said.includes(description))?.[1];
  if (!recorded) return null;
  if (recorded.where === "about") {
    const block = texts
      .map((t) => /<current_app acronym="([^"]+)"[^>]*>([\s\S]*?)<\/current_app>/.exec(t))
      .filter((m) => m !== null)
      .at(-1);
    if (!block) return null;
    // Its pipelines by their titles, with the acronyms they have here.
    const shown = [...block[2].matchAll(/<app_pipeline>\n([\s\S]*?)<\/app_pipeline>/g)].map((m) => parse(m[1]) as Part);
    const byTitle = new Map(shown.map((p) => [String(p.title), acronymOf(p)]));
    const names = new Map(
      [...recorded.pipelines, ...shown].map((p) => [acronymOf(p), byTitle.get(String(p.title)) ?? acronymOf(p)] as [string, string]),
    );
    const { app, pipelines } = renamed(recorded, block[1], names);
    const summary = `As asked: ${recorded.name}`;
    const moved = pipelines.map((part) => ({ summary, kind: "pipeline" as const, changes: String(part.acronym), part }));
    if (!app) return moved;
    // A field the change removes that a pipeline uses: each part is checked as it is written, so the App keeps the
    // fields it has until its pipelines are moved off them, then is written as recorded (as the model did, in steps).
    const before = parse(block[2].split("<app_pipeline>")[0]) as Part;
    const kept = withFieldsOf(app, before);
    return kept
      ? [{ summary, kind: "app", changes: block[1], part: kept }, ...moved, { summary, kind: "app", changes: block[1], part: app }]
      : [{ summary, kind: "app", changes: block[1], part: app }, ...moved];
  }
  const current = texts
    .map((t) => /<current_pipeline[^>]*>\n([\s\S]*?)<\/current_pipeline>/.exec(t)?.[1])
    .filter(Boolean)
    .at(-1);
  if (!current) return null;
  const now = parse(current) as Part;
  const part = { ...recorded.pipelines[0], acronym: acronymOf(now), ...(now.app ? { app: now.app } : {}) };
  return [{ summary: `As asked: ${recorded.name}`, kind: "pipeline", changes: acronymOf(now), part }];
}

/** The App with the fields `before` has that it removes put back; null when it removes none. */
function withFieldsOf(app: Part, before: Part): Part | null {
  type Types = Record<string, { fields?: Part }>;
  const types = structuredClone((app.types ?? {}) as Types);
  let removed = false;
  for (const [name, type] of Object.entries((before.types ?? {}) as Types)) {
    if (!types[name]) continue;
    for (const [field, spec] of Object.entries(type.fields ?? {})) {
      if (types[name].fields && !(field in types[name].fields)) {
        types[name].fields[field] = spec;
        removed = true;
      }
    }
  }
  return removed ? { ...app, types } : null;
}
