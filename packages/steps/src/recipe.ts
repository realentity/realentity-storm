import { AcronymSchema } from "@realentity/storm-shared";
import { z } from "zod";

/**
 * A site recipe (docs/design.md §2.4): how to read a list from a site, as saved selectors, so `browser.extract` runs the same
 * way every time without an LLM. A `Recipe` row (M74-T6c2: an acronym, a title and the site it reads, fixed when it is
 * made) with its versions (`RecipeVersion`); runs use the latest version. Recipes only read: they open pages on their
 * own site and follow its "next page", nothing else.
 */

/** M74-T6c2: a recipe as a pipeline names it: by its acronym, e.g. "jobs_search"; a saved version holds its id. */
export const RecipeAcronymSchema = AcronymSchema.describe('a saved recipe\'s acronym, e.g. "jobs_search"');

const Name = z.string().regex(/^[a-z][a-zA-Z0-9]{0,39}$/, "a camelCase name");
const Selector = z.string().min(1).max(500);
/** A URL with {param} placeholders, filled URL-encoded. */
const Template = z.string().min(1).max(2000);

const FieldSchema = z
  .object({
    /** Inside the item; left out: the item itself. */
    selector: Selector.optional(),
    /** An attribute (href: resolved to an absolute URL); left out: the visible text. */
    attr: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,39}$/)
      .optional(),
    /** An item without it means the recipe no longer matches the page. */
    required: z.boolean().default(false),
  })
  .strict();

export const RecipeSchema = z
  .object({
    /** The list's first page, e.g. "https://jobs.example.com/jobs/{category}/?seniority={seniority}". */
    url: Template,
    /** The placeholders of `url`; a default makes one optional. */
    params: z.record(Name, z.object({ description: z.string().max(200).optional(), default: z.string().max(200).optional() }).strict()).default({}),
    /** One element per list item. */
    item: Selector,
    fields: z.record(Name, FieldSchema).refine((fields) => Object.keys(fields).length > 0, "at least one field"),
    /** The field that identifies an item (deduplication, JobPosting.url). */
    key: Name.default("url"),
    /** Shown instead of items when the search has no results: an empty list, not a broken recipe. */
    empty: Selector.optional(),
    /**
     * The next page: a link to follow, a URL with {page} (from `start`); or more items on the same page: a "Load more"
     * button to press (`more`), or scrolling to the bottom (`scroll`). Pressed or scrolled, each time counts as a page.
     */
    next: z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("link"), selector: Selector }).strict(),
        z.object({ kind: z.literal("page"), url: Template, start: z.number().int().min(0).max(100).default(2) }).strict(),
        z.object({ kind: z.literal("more"), selector: Selector }).strict(),
        z.object({ kind: z.literal("scroll") }).strict(),
      ])
      .optional(),
    /**
     * More fields from each item's own page, read by browser.details (after data.dedupe, so only new items are opened):
     * `link` names the field with the page's address (on the recipe's site), `fields` are read on that page.
     */
    detail: z
      .object({
        link: Name.default("url"),
        fields: z.record(Name, FieldSchema).refine((fields) => Object.keys(fields).length > 0, "at least one field"),
      })
      .strict()
      .optional(),
    maxPages: z.number().int().min(1).max(20).default(5),
    /** Between pages (and presses, and scrolls): a person's pace, not a crawler's. */
    delayMs: z.number().int().min(500).max(10_000).default(1_500),
  })
  .strict();
export type Recipe = z.infer<typeof RecipeSchema>;

/**
 * M74-T6c2: the site a recipe reading this address gets, fixed when it is made: its host, lowercase, without "www."
 * (onSite lets the www. host in). Null when it isn't an http(s) address, or its host has a {placeholder}.
 */
export function siteOfUrl(url: string): string | null {
  const host = /^https?:\/\/([^/?#]*)/i.exec(url.trim())?.[1];
  if (!host || host.includes("{") || host.includes("}")) return null;
  try {
    const parsed = new URL(url.trim().replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, "x"));
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname || hostname.startsWith("[")) return null;
    return hostname.startsWith("www.") && hostname.length > 4 ? hostname.slice(4) : hostname;
  } catch {
    return null;
  }
}

/** The site itself or its www. host: a recipe never leaves it. */
export function onSite(url: string, site: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && (host === site || host === `www.${site}`);
  } catch {
    return false;
  }
}

/** The placeholders in a template, in order. */
export function placeholders(template: string): string[] {
  return [...template.matchAll(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g)].map((match) => match[1]);
}

/** Fills {name} placeholders, URL-encoded; a missing value without a default is an error. */
export function fillTemplate(template: string, values: Record<string, string>, params: Recipe["params"] = {}): string {
  return template.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (_, name: string) => {
    const value = values[name] ?? params[name]?.default;
    if (value === undefined) throw new Error(`The recipe needs "${name}" (params.${name})`);
    return encodeURIComponent(value);
  });
}

/**
 * What is wrong with a recipe beyond its shape (the schema checks that), as messages; empty: fine. `site`: the recipe's
 * (M74-T6c2: fixed on it), which every address it opens is on.
 */
export function recipeProblems(site: string, recipe: Recipe): string[] {
  const problems: string[] = [];
  if (!(recipe.key in recipe.fields)) problems.push(`key "${recipe.key}" is not one of the fields`);
  const declared = new Set(Object.keys(recipe.params));
  const templates = [recipe.url, ...(recipe.next?.kind === "page" ? [recipe.next.url] : [])];
  for (const template of templates) {
    for (const placeholder of placeholders(template)) {
      if (placeholder !== "page" && !declared.has(placeholder)) problems.push(`{${placeholder}} in ${template} is not in params`);
    }
    const sample = template.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, "x");
    if (!onSite(sample, site)) problems.push(`${template} is not on ${site}`);
  }
  if (placeholders(recipe.url).includes("page")) problems.push("{page} belongs in next.url, not url");
  if (recipe.next?.kind === "page" && !placeholders(recipe.next.url).includes("page")) problems.push("next.url has no {page}");
  if (recipe.detail) {
    if (!(recipe.detail.link in recipe.fields)) problems.push(`detail.link "${recipe.detail.link}" is not one of the fields`);
    for (const field of Object.keys(recipe.detail.fields)) {
      if (field in recipe.fields) problems.push(`detail field "${field}" is already a field of the list`);
      if (field === "source") problems.push('"source" is the recipe\'s acronym in each item: name the detail field otherwise');
    }
  }
  return problems;
}
