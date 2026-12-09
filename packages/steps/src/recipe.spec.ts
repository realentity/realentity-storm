import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { fillTemplate, onSite, RecipeAcronymSchema, recipeProblems, RecipeSchema, siteOfUrl } from "./recipe";

const ROOT = join(__dirname, "../../..");

const recipe = (overrides: Record<string, unknown> = {}) =>
  RecipeSchema.parse({
    url: "https://dev.bg/company/jobs/{category}/",
    params: { category: {} },
    item: ".job-list-item",
    fields: { url: { selector: "a.overlay-link", attr: "href", required: true }, title: { selector: ".job-title", required: true } },
    next: { kind: "page", url: "https://dev.bg/company/jobs/{category}/?_paged={page}" },
    ...overrides,
  });

describe("recipes", () => {
  it("has examples that import as they are (recipes/, the walkthrough in docs/recipes.md)", () => {
    const guide = readFileSync(join(ROOT, "docs/recipes.md"), "utf8");
    const walkthrough = [...guide.matchAll(/```yaml\r?\n(url:[\s\S]*?)```/g)].map((match) => match[1]);
    expect(walkthrough).toHaveLength(1);
    const examples = [
      readFileSync(join(ROOT, "recipes/example-jobs.yaml"), "utf8"),
      readFileSync(join(ROOT, "recipes/example-listings.yaml"), "utf8"),
      readFileSync(join(ROOT, "recipes/example-tenders.yaml"), "utf8"),
      readFileSync(join(ROOT, "recipes/grants-gov-search.yaml"), "utf8"),
      readFileSync(join(ROOT, "recipes/eu-funding-calls.yaml"), "utf8"),
      walkthrough[0],
    ];
    for (const text of examples) {
      const parsed = RecipeSchema.parse(parseYaml(text));
      const site = siteOfUrl(parsed.url);
      expect(site).not.toBeNull();
      expect(recipeProblems(site!, parsed)).toEqual([]);
    }
  });

  // M74-T6c2: a pipeline names a recipe by its acronym; the recipe's site is fixed when it is made, from its address.
  it("is named by acronym", () => {
    expect(RecipeAcronymSchema.safeParse("jobs_search").success).toBe(true);
    for (const name of ["dev.bg/search", "Jobs", "jobs-search", "1jobs", ""]) expect(RecipeAcronymSchema.safeParse(name).success).toBe(false);
  });

  it("gets its site from its address: the host, lowercase, without www.; none for a placeholder in the host", () => {
    expect(siteOfUrl("https://dev.bg/company/jobs/{category}/")).toBe("dev.bg");
    expect(siteOfUrl("https://WWW.Dev.bg/x?q={q}")).toBe("dev.bg");
    expect(siteOfUrl("http://jobs.localhost:4100/search?q={query}")).toBe("jobs.localhost");
    for (const url of ["https://{city}.example.com/", "ftp://dev.bg/", "dev.bg/search", "javascript:alert(1)", "https:///x"]) {
      expect(siteOfUrl(url)).toBeNull();
    }
  });

  it("stays on its site: the host or its www. host, http(s) only", () => {
    expect(onSite("https://dev.bg/x", "dev.bg")).toBe(true);
    expect(onSite("https://www.dev.bg/x", "dev.bg")).toBe(true);
    for (const url of ["https://dev.bg.evil.net/x", "https://evil.net/?dev.bg", "javascript:alert(1)", "ftp://dev.bg/", "not a url"]) {
      expect(onSite(url, "dev.bg")).toBe(false);
    }
  });

  it("fills placeholders URL-encoded, from the values or the param's default", () => {
    const params = { city: { default: "София" } };
    expect(fillTemplate("https://dev.bg/?q={q}&city={city}", { q: "C# & .NET" }, params)).toBe(
      "https://dev.bg/?q=C%23%20%26%20.NET&city=%D0%A1%D0%BE%D1%84%D0%B8%D1%8F",
    );
    expect(() => fillTemplate("https://dev.bg/{q}/", {})).toThrow('The recipe needs "q"');
  });

  it("is checked beyond its shape: key, declared params, its own site, {page} only for paging", () => {
    expect(recipeProblems("dev.bg", recipe())).toEqual([]);
    expect(recipeProblems("dev.bg", recipe({ key: "link" }))).toEqual(['key "link" is not one of the fields']);
    expect(recipeProblems("dev.bg", recipe({ params: {} }))).toEqual([
      "{category} in https://dev.bg/company/jobs/{category}/ is not in params",
      "{category} in https://dev.bg/company/jobs/{category}/?_paged={page} is not in params",
    ]);
    expect(recipeProblems("dev.bg", recipe({ url: "https://{category}.evil.net/" }))).toContain("https://{category}.evil.net/ is not on dev.bg");
    expect(recipeProblems("dev.bg", recipe({ next: { kind: "page", url: "https://dev.bg/jobs/{category}/" } }))).toEqual([
      "next.url has no {page}",
    ]);
  });

  it('pages by a link, a page number, a "Load more" button or scrolling', () => {
    expect(recipe({ next: { kind: "more", selector: "button.load-more" } }).next).toEqual({ kind: "more", selector: "button.load-more" });
    expect(recipe({ next: { kind: "scroll" } }).next).toEqual({ kind: "scroll" });
    expect(recipeProblems("dev.bg", recipe({ next: { kind: "scroll" } }))).toEqual([]);
    expect(RecipeSchema.safeParse({ ...recipe(), next: { kind: "more" } }).success).toBe(false);
    expect(RecipeSchema.safeParse({ ...recipe(), next: { kind: "scroll", selector: "#bottom" } }).success).toBe(false);
    expect(RecipeSchema.safeParse({ ...recipe(), next: { kind: "click", selector: "a" } }).success).toBe(false);
  });

  it("reads more fields on each item's own page: from a field of the list, under new names", () => {
    const detail = (d: Record<string, unknown>) => recipe({ detail: d });
    expect(detail({ fields: { salary: { selector: ".salary" } } }).detail).toEqual({ link: "url", fields: { salary: { selector: ".salary", required: false } } });
    expect(recipeProblems("dev.bg", detail({ fields: { salary: { selector: ".salary" } } }))).toEqual([]);
    expect(recipeProblems("dev.bg", detail({ link: "page", fields: { title: { selector: "h1" }, source: {} } }))).toEqual([
      'detail.link "page" is not one of the fields',
      'detail field "title" is already a field of the list',
      '"source" is the recipe\'s acronym in each item: name the detail field otherwise',
    ]);
    expect(RecipeSchema.safeParse({ ...recipe(), detail: { fields: {} } }).success).toBe(false);
  });

  it("reads at a person's pace and a bounded number of pages", () => {
    expect(recipe()).toMatchObject({ key: "url", maxPages: 5, delayMs: 1500 });
    expect(RecipeSchema.safeParse({ ...recipe(), delayMs: 100 }).success).toBe(false);
    expect(RecipeSchema.safeParse({ ...recipe(), maxPages: 50 }).success).toBe(false);
  });
});
