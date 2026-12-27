import { expect, test } from "@playwright/test";
import { installExample, pipelineIdOf, waitForRun } from "./support";

// M73-T6: Prices through the UI: installed from the gallery, a product and three shops added on its pages, Check
// prices run by hand. The shops' pages are stand-ins (src/test-steps.ts): one with its product data, one with only
// text (read by the model, src/test-llm.ts), one that can't be read.
test("Prices: one product at three shops, read from product data and from text, under its target told, an unread page told", async ({
  page,
}) => {
  const appId = await installExample(page, "prices");
  await page.goto(`/a/${appId}/product`);
  await page.getByTestId("add-entity").click();
  let form = page.getByTestId("add-form");
  await form.getByLabel("Name", { exact: true }).fill("Winter jacket");
  await form.getByLabel("Target", { exact: true }).fill("80");
  await form.getByLabel("Currency", { exact: true }).fill("EUR");
  await form.getByLabel("Watched", { exact: true }).selectOption({ label: "Yes" });
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Winter jacket" })).toBeVisible();
  for (const [name, url] of [
    ["Jacket at shop.example", "https://shop.example/structured/jacket"],
    ["Jacket at store.example", "https://store.example/text-only/jacket"],
    ["Jacket at old.example", "https://old.example/gone/jacket"],
  ]) {
    await page.goto(`/a/${appId}/shop`);
    await page.getByTestId("add-entity").click();
    form = page.getByTestId("add-form");
    await form.getByLabel("Name", { exact: true }).fill(name);
    await form.getByTestId("ref-product").selectOption({ label: "Winter jacket" });
    await form.getByLabel("Page", { exact: true }).fill(url);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
  }

  // Check prices, by hand: the text-only shop under the target, told; the page that can't be read, told too.
  await page.goto(`/pipelines/${await pipelineIdOf(page, appId, "Check prices")}`);
  await page.getByTestId("run-now").click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  const run = await waitForRun(page, page.url().split("/").pop()!, "DONE");
  const told = (key: string) =>
    run.steps.filter((s) => s.stepKey === key && s.status === "DONE").map((s) => (s.input as { text: string }).text);
  const [news] = told("tell");
  expect(news).toMatch(/^Prices:\n/);
  expect(news).toContain("Winter jacket: 74.50 EUR at store.example, at or under your target 80.00 EUR");
  expect(news).toContain("https://store.example/text-only/jacket");
  expect(told("trouble")).toEqual(["Prices: can't read Winter jacket at old.example: the page answered 404"]);
  // The text-only page went to the model; the others didn't.
  expect(run.steps.filter((s) => s.stepKey === "fromText" && s.status === "DONE")).toHaveLength(1);

  // The offers by product, the cheapest first, the unread one with its problem.
  await page.goto(`/a/${appId}/offer`);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("store.example");
  await expect(rows.nth(0)).toContainText("74.50 EUR");
  await expect(rows.nth(1)).toContainText("shop.example");
  await expect(rows.nth(1)).toContainText("89.90 EUR");
  await expect(rows.filter({ hasText: "old.example" })).toContainText("the page answered 404");
  // An offer's page: its price over time.
  await rows.nth(0).getByRole("link", { name: "store.example", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Price", exact: true })).toBeVisible();
});
