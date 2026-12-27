import type { AppDefinition, AppPipelineView } from "./app";
import type { ViewIcon } from "./view";

/**
 * M77: Storm's own Apps (system Apps). Each user has one of each, made with the user. A system App is a shell: its
 * screens, tables and steps are Storm's code, not an App text; it can't be deleted, renamed or edited, and its pipelines
 * are the user's own (`app: <acronym>`). A later one is one more entry here (and its screens).
 */
export interface SystemApp {
  /** Its acronym: reserved, no App of the user's may take it. */
  acronym: string;
  /** What people read; never changed. */
  title: string;
  description: string;
  icon: ViewIcon;
  /** The web page it opens. */
  page: string;
  /** Its pipelines' examples, in examples/system/<folder>, what its page sets up; null: Storm writes them (the recipes'). */
  folder: string | null;
}

export const SYSTEM_APPS = {
  topics: {
    acronym: "topics",
    title: "Topics",
    description: "What your email is about: topics, their facts, and the replies Storm drafts from them.",
    icon: "tag",
    page: "/topics",
    folder: "topics",
  },
  site_recipes: {
    acronym: "site_recipes",
    title: "Site recipes",
    description: "Recipes for sites without an API: Storm learns one from your browser, then follows it.",
    icon: "world",
    page: "/recipes",
    folder: null,
  },
  daily_digest: {
    acronym: "daily_digest",
    title: "Daily digest",
    description: "One Telegram message a day: what ran, what waits for you, what failed, what the LLM cost.",
    icon: "news",
    page: "/daily-digest",
    folder: "daily-digest",
  },
} as const satisfies Readonly<Record<string, SystemApp>>;

/** M77-T2b: one of Storm's own Apps, for its page: what it is and its pipelines. */
export interface SystemAppView {
  appId: string;
  key: SystemAppKey;
  title: string;
  description: string;
  icon: ViewIcon;
  pipelines: AppPipelineView[];
}

/** Which system App: `topics`, `site_recipes`, `daily_digest`. */
export type SystemAppKey = keyof typeof SYSTEM_APPS;

export const SYSTEM_APP_KEYS = Object.keys(SYSTEM_APPS) as SystemAppKey[];

/** The acronyms the system Apps hold: no App of the user's may take one. */
export const RESERVED_APP_ACRONYMS: ReadonlySet<string> = new Set(SYSTEM_APP_KEYS.map((key) => SYSTEM_APPS[key].acronym));

export function isSystemAppKey(key: string): key is SystemAppKey {
  return Object.hasOwn(SYSTEM_APPS, key);
}

/**
 * M77-T2: what the compiler checks a pipeline of one against (`app: <acronym>`): its title and acronym, no types (its
 * data is Storm's own tables, not data items). Built, not parsed: an App text needs a type.
 */
export function systemAppDefinition(key: SystemAppKey): AppDefinition {
  const { acronym, title, description, icon } = SYSTEM_APPS[key];
  return { title, acronym, description, icon, types: {}, pages: [] };
}

/** The system App whose acronym this is, if any. */
export function systemAppOfAcronym(acronym: string): SystemAppKey | null {
  return SYSTEM_APP_KEYS.find((key) => SYSTEM_APPS[key].acronym === acronym) ?? null;
}
