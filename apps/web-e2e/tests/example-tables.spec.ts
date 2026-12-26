import { expect, test } from "@playwright/test";
import { addCredentialForNeed, installExample } from "./support";

// M73-T6: Tables through the UI: installed from the gallery, its database chosen on its page (a credential added
// there), counted from its list's button twice (db.query is a stand-in: src/test-steps.ts), the counts and the chart.
test("Tables: installed, its database added on its page, counted twice from its list, the latest counts and their chart", async ({
  page,
}) => {
  const appId = await installExample(page, "tables");

  // Its database: none fits, so one is added from the slot and chosen.
  const needs = page.getByTestId("needs-card");
  await expect(needs.getByTestId("needs-missing")).toHaveText("1 to fill in");
  await addCredentialForNeed(page, "database", "postgresql://reader:made-up@db.example.org:5432/app");
  await expect(needs.getByTestId("needs-missing")).toHaveCount(0);

  // Counted from the list's button: the tables, the biggest first.
  const count = async () => {
    await page.goto(`/a/${appId}/table`);
    await page.getByRole("button", { name: "Count now" }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    await expect(page.getByTestId("run-status")).toContainText("done", { timeout: 30_000 });
    await page.goto(`/a/${appId}/table`);
  };
  await count();
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("orders");
  await expect(rows.first()).toContainText("1,100");
  await expect(rows.last()).toContainText("users");

  // Again: the latest count, and a chart of both.
  await count();
  await expect(rows.first()).toContainText("1,200");
  const chart = page.locator(".card", { has: page.getByRole("heading", { name: "Rows" }) });
  await expect(chart.locator("svg")).toBeVisible();
  await expect(chart).toContainText("orders");

  // A table's own page charts its own.
  await rows.first().getByRole("link", { name: "orders" }).click();
  await expect(page.locator(".card", { has: page.getByRole("heading", { name: "Rows" }) }).locator("svg")).toBeVisible();
});
