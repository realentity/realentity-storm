import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { acronymFromTitle } from "@realentity/storm-shared";
import { parse } from "yaml";

/**
 * M73-T7: the builder's recorded answers (apps/api/evals/recordings.json, recorded from paid runs and judged on every
 * change by builder-recordings.spec.ts), replayed in the browser: an example App's description, as its case says it, is
 * said back as the plan of the App it recorded; agreed, that App and its pipelines are proposed as recorded. Each replay
 * gets acronyms of its own (`<recorded>_<tag>`), the places that name them (a pipeline's app, a button's run, a
 * flow.later's pipeline) with them: the browser tests' user has the gallery's Apps already.
 */

const EVALS = resolve(__dirname, "../../api/evals");

interface Recorded {
  /** The case's name. */
  name: string;
  app: Record<string, unknown>;
  pipelines: Record<string, unknown>[];
  cannot: string[];
}

type Part = Record<string, unknown>;

let loaded: Map<string, Recorded> | null = null;

/** The recorded example Apps, by the description their case says. */
function recordings(): Map<string, Recorded> {
  if (loaded) return loaded;
  const cases = JSON.parse(readFileSync(resolve(EVALS, "builder-cases.json"), "utf8")) as {
    name: string;
    file?: string;
    description: string;
  }[];
  const runs = JSON.parse(readFileSync(resolve(EVALS, "recordings.json"), "utf8")) as {
    name: string;
    turns: { appProposal: { source: string; pipelines: string[] } | null; brief: { cannot?: string[] } | null }[];
  }[];
  loaded = new Map();
  for (const c of cases.filter((k) => k.file?.startsWith("apps/"))) {
    const run = runs.find((r) => r.name === c.name);
    const proposal = run?.turns.findLast((t) => t.appProposal)?.appProposal;
    if (!run || !proposal) continue;
    loaded.set(c.description.trim(), {
      name: c.name,
      app: parse(proposal.source) as Part,
      pipelines: proposal.pipelines.map((p) => parse(p) as Part),
      cannot: run.turns.find((t) => t.brief)?.brief?.cannot ?? [],
    });
  }
  return loaded;
}

/** The names of the cases with a recorded App: the ones a test can replay. */
export function replayable(): { name: string; description: string; recorded: { title: string; pipelines: { title: string }[] } }[] {
  return [...recordings()].map(([description, r]) => ({
    name: r.name,
    description,
    recorded: { title: String(r.app.title), pipelines: r.pipelines.map((p) => ({ title: String(p.title) })) },
  }));
}

/** Each description's tag, given when its plan is said: the proposal after it uses the same acronyms. */
const tags = new Map<string, string>();

function renamed(recorded: Recorded, tag: string): { app: Part; pipelines: Part[]; acronym: string } {
  const old = (p: Part) => (typeof p.acronym === "string" ? p.acronym : acronymFromTitle(String(p.title)))!;
  const oldApp = old(recorded.app);
  const acronym = `${oldApp}_${tag}`;
  const names = new Map(recorded.pipelines.map((p) => [old(p), `${old(p)}_${tag}`]));
  // A pipeline named where one is: a button's run, a flow.later's pipeline, a trigger's.
  const rename = (value: unknown, key = ""): unknown => {
    if (Array.isArray(value)) return value.map((v) => rename(v));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rename(v, k)]));
    if ((key === "run" || key === "pipeline") && typeof value === "string") return names.get(value) ?? value;
    return value;
  };
  return {
    acronym,
    app: { ...(rename(recorded.app) as Part), acronym },
    pipelines: recorded.pipelines.map((p) => ({
      ...(rename(p) as Part),
      acronym: names.get(old(p)),
      ...(p.app === oldApp ? { app: acronym } : {}),
    })),
  };
}

/** The recorded description a message says, if it says one. */
function described(text: string): string | undefined {
  return [...recordings().keys()].find((description) => text.includes(description));
}

/** A recorded App's description said: its plan, as the model said it back. */
export function replayedPlan(text: string): Record<string, unknown> | null {
  const said = described(text);
  if (!said) return null;
  const recorded = recordings().get(said)!;
  const tag = `r${(Date.now() % 46_656).toString(36)}${Math.floor(Math.random() * 36).toString(36)}`;
  tags.set(said, tag);
  const { app, pipelines, acronym } = renamed(recorded, tag);
  const types = Object.entries((app.types ?? {}) as Record<string, { fields?: Record<string, unknown> }>).map(([name, type]) => ({
    acronym: name,
    title: name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
    about: `a ${name.replace(/_/g, " ")}`,
    fields: Object.keys(type.fields ?? {}).slice(0, 30),
  }));
  return {
    summary: (typeof app.description === "string" ? app.description : recorded.name).slice(0, 500),
    app: { acronym, title: String(app.title), types },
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

/** Agreed after a recorded App's plan: the App and its pipelines, as recorded, each written whole. */
export function replayedParts(texts: string[]): { summary: string; kind: "app" | "pipeline"; changes: null; part: Part }[] | null {
  const said = texts.map(described).findLast((d) => d !== undefined && tags.has(d));
  if (!said) return null;
  const recorded = recordings().get(said)!;
  const { app, pipelines } = renamed(recorded, tags.get(said)!);
  const summary = typeof app.description === "string" ? app.description : recorded.name;
  return [
    { summary, kind: "app", changes: null, part: app },
    ...pipelines.map((part) => ({ summary, kind: "pipeline" as const, changes: null, part })),
  ];
}
