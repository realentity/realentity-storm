import { createPrismaConnection, type Prisma } from "@realentity/storm-db";
import { expect, test, type Page } from "@playwright/test";
import { TAUGHT } from "../src/test-steps";
import { unique } from "./support";

// M73-T5: the Recipes pages (M9, M11-T3, M74-T6c2): a recipe imported, its page, Try, an edit, a proposed fix, teach mode.
// browser.extract, browser.details and browser.teach are stand-ins (src/test-steps.ts): no site is opened.

const RECIPE = `url: https://jobs.example.org/search?q={query}
params: { query: { description: "what to search for" } }
item: article.job
fields:
  url: { selector: a, attr: href, required: true }
  title: { selector: h2, required: true }
`;

/** A recipe imported from the Recipes page; its acronym. */
async function imported(page: Page, title: string): Promise<string> {
  await page.goto("/recipes");
  await page.getByRole("button", { name: "Import" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title").fill(title);
  await dialog.getByLabel("Recipe (YAML or JSON)").fill(RECIPE);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  const row = page.getByTestId("recipes").locator("tr", { hasText: title });
  await expect(row).toContainText("jobs.example.org");
  return (await row.getByTestId("recipe-acronym").textContent())!;
}

test("a recipe imported: listed with its site, its page says what it reads, Try reads a list, an edit is its next version", async ({
  page,
}) => {
  const title = unique("Jobs board");
  const acronym = await imported(page, title);
  const row = page.getByTestId("recipes").locator("tr", { hasText: title });
  await expect(row).toContainText("v1");

  await row.getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(new RegExp(`/recipes/${acronym}$`));
  await expect(page.getByTestId("recipe-site")).toContainText("Reads jobs.example.org only");
  await expect(page.getByTestId("recipe-site")).toContainText(`Pipelines name it ${acronym}`);

  // Try: what it reads now, as a run would; a page it no longer matches says so.
  const tryIt = page.getByTestId("try-recipe");
  await tryIt.getByLabel(/query/).fill("dotnet");
  await tryIt.getByRole("button", { name: "Try" }).click();
  await expect(tryIt.getByTestId("try-result")).toContainText("2 items on 2 pages.", { timeout: 20_000 });
  await expect(tryIt.getByTestId("try-items")).toContainText("dotnet developer 1");
  await tryIt.getByLabel(/query/).fill("redesigned");
  await tryIt.getByRole("button", { name: "Try" }).click();
  await expect(tryIt.getByTestId("try-result")).toContainText('"article.job" matched nothing', { timeout: 20_000 });

  // An edit is checked like an import, and saved as v2; v1 stays.
  await page.getByRole("button", { name: "Edit" }).first().click();
  const editor = page.getByTestId("recipe-editor");
  await editor.getByLabel("Recipe (YAML)").fill(RECIPE.replace("https://jobs.example.org/", "https://evil.example/"));
  await editor.getByRole("button", { name: "Save as v2" }).click();
  await expect(editor).toContainText("jobs.example.org");
  await editor.getByLabel("Recipe (YAML)").fill(RECIPE.replace("title: { selector: h2", "title: { selector: h3"));
  await editor.getByRole("button", { name: "Save as v2" }).click();
  await expect(page.getByText("Saved as v2")).toBeVisible();
  await expect(page.locator(".card-title", { hasText: /^v2/ })).toContainText("in use");
  await expect(page.locator(".card-title", { hasText: /^v1$/ })).toBeVisible();
});

test("a fix the agent proposed: listed as to check, saved as the next version; another one discarded", async ({ page }) => {
  const title = unique("Fixed board");
  const acronym = await imported(page, title);
  // As browser.extract's fallback leaves it (recipe-fallback.ts): the latest version broken, a fix proposed.
  const propose = async (version: number, item: string) => {
    const db = createPrismaConnection();
    try {
      const recipe = await db.client.recipe.findFirstOrThrow({ where: { acronym } });
      const fixed = { ...TAUGHT, item } as Prisma.InputJsonValue;
      await db.client.recipeVersion.updateMany({
        where: { recipeId: recipe.recipeId, version },
        data: { brokenAt: new Date(), brokenReason: '"article.job" matched nothing', proposed: fixed, proposedAt: new Date() },
      });
    } finally {
      await db.close();
    }
  };

  await propose(1, "li.job");
  await page.goto("/recipes");
  const row = page.getByTestId("recipes").locator("tr", { hasText: title });
  await expect(row).toContainText("Broken since");
  await row.getByRole("link", { name: "A fix is proposed: check it" }).click();
  const fix = page.getByTestId("proposed-fix");
  await expect(fix).toContainText("A fix for v1, proposed by the agent");
  await expect(fix).toContainText("li.job");
  await fix.getByTestId("approve-fix").click();
  await expect(page.getByText("Saved as v2")).toBeVisible();
  await expect(fix).toHaveCount(0);

  await propose(2, "div.job");
  await page.reload();
  await expect(fix).toContainText("A fix for v2");
  await fix.getByRole("button", { name: "Discard" }).click();
  await expect(page.getByText("Fix discarded")).toBeVisible();
  await expect(fix).toHaveCount(0);
  await expect(page.locator(".card-title", { hasText: /^v3/ })).toHaveCount(0);
});

test("teach mode: the live browser waits on the run page, Continue twice saves what was checked as v1", async ({ page }) => {
  const title = unique("Taught board");
  await page.goto("/recipes");
  await page.getByTestId("teach").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId("teach-steps")).toContainText("The run page opens");
  await dialog.getByLabel("Title").fill(title);
  await dialog.getByLabel("Search results page").fill("https://jobs.example.org/search?q=dotnet");
  await dialog.getByLabel("Params").fill("query=dotnet");
  await dialog.getByRole("button", { name: "Open the live browser" }).click();

  await expect(page).toHaveURL(/\/runs\//);
  await expect(page.getByTestId("teach-guide")).toContainText("Teach mode.");
  const banner = page.getByTestId("takeover-banner");
  await expect(banner).toContainText("show the list to read", { timeout: 20_000 });
  await page.getByTestId("live-view").getByTestId("continue").click();
  await expect(banner).toContainText("2 items read on this page (outlined)");
  await expect(banner).toContainText("Continue saves it as v1");
  await page.getByTestId("live-view").getByTestId("continue").click();
  await expect(page.getByTestId("run-status")).toContainText("done", { timeout: 20_000 });

  await page.goto("/recipes");
  const row = page.getByTestId("recipes").locator("tr", { hasText: title });
  await expect(row).toContainText("jobs.example.org");
  await expect(row).toContainText("v1");
  await row.getByRole("link", { name: title }).click();
  await expect(page.getByRole("link", { name: "taught" })).toBeVisible();
});
