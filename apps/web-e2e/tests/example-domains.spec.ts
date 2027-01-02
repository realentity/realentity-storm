import { expect, test } from "@playwright/test";
import { installExample, waitForRun } from "./support";

// M84-T3: Domains through the UI: installed from the gallery, four Domains added (the registries are stand-ins,
// src/test-steps.ts): example.com yours, its site's certificate 6 days from its end; example.net and example.org wanted;
// example.io, an extension not looked up. The first look: each phase, yours told once for the registration and once for
// the certificate. The second: example.net pending delete, example.org free, each a Step and told; the deadlines not
// again. A Wish's Find names: the names proposed, checked, the free ones told.
test("Domains: yours told before they expire; a wanted one followed to free; names found for a wish", async ({ page }) => {
  test.setTimeout(120_000);
  const appId = await installExample(page, "domains");

  const add = async (name: string, kind: string, site?: string) => {
    await page.goto(`/a/${appId}/domain`);
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    await form.getByLabel("Name", { exact: true }).fill(name);
    await form.getByLabel("Kind", { exact: true }).selectOption(kind);
    if (site) await form.getByLabel("Site", { exact: true }).fill(site);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
  };
  await add("example.com", "mine", "https://soon.example.com");
  await add("example.net", "wanted");
  await add("example.org", "wanted");
  await add("example.io", "wanted");

  const lookUp = async () => {
    await page.goto(`/a/${appId}/domain`);
    await page.getByRole("button", { name: "Look up now" }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    return waitForRun(page, page.url().split("/").pop()!, "DONE");
  };
  const toldIn = (run: Awaited<ReturnType<typeof lookUp>>) =>
    run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);

  // The first look: each phase; yours told, each deadline once (the certificate at its tightest line).
  const first = await lookUp();
  const saved = first.steps.find((s) => s.stepKey === "keep")!.input as { items: Record<string, unknown>[] };
  expect(saved.items.map((i) => [i.name, i.phase])).toEqual([
    ["example.com", "registered"],
    ["example.io", "unknown"],
    ["example.net", "redemption"],
    ["example.org", "pending_delete"],
  ]);
  expect(saved.items[0]).toMatchObject({ registrar: "Example Registrar", days_left: 24, cert_days: 6 });
  expect(saved.items[3].drops).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(toldIn(first)).toEqual(["Your domains:\n⏳ example.com (certificate): 6 days left\n⏳ example.com (registration): 24 days left"]);

  // The second: each wanted one's step told; the deadlines not again.
  const second = await lookUp();
  const told = toldIn(second);
  expect(told).toHaveLength(1);
  expect(told[0]).toMatch(/^Your domains:\n• example\.net is pending delete, drops around \d{4}-\d{2}-\d{2}\n• example\.org is available: register it at a registrar now$/);
  await page.goto(`/a/${appId}/domain`);
  await page.getByRole("link", { name: "example.org", exact: true }).click();
  await expect(page.getByTestId("related-row").filter({ hasText: "pending_delete" }).filter({ hasText: "available" })).toHaveCount(1);

  // A Wish, and its Find names button: the names checked in both extensions, the free ones told.
  await page.goto(`/a/${appId}/wish`);
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  await form.getByLabel("Title", { exact: true }).fill("Cooking blog");
  await form.getByLabel("What it is for", { exact: true }).fill("Recipes for busy parents");
  for (const extension of ["com", "org"]) await form.getByTestId("checks-extensions").getByLabel(extension, { exact: true }).check();
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Cooking blog" })).toBeVisible();
  await page.getByRole("button", { name: "Find names" }).click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  const names = await waitForRun(page, page.url().split("/").pop()!, "DONE");
  const ideas = names.steps.find((s) => s.stepKey === "keep")!.input as { items: { name: string; free: boolean; wish: string }[] };
  expect(ideas.items.length).toBeGreaterThan(0);
  expect(ideas.items.every((i) => i.free && i.wish === "Cooking blog" && /\.(com|org)$/.test(i.name))).toBe(true);
  expect(new Set(ideas.items.map((i) => i.name.split(".").pop()))).toEqual(new Set(["com", "org"]));
  expect(toldIn(names)[0]).toMatch(/^Free names for Cooking blog: .+\.com/);
});
