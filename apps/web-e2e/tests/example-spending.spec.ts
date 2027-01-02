import { expect, test } from "@playwright/test";
import {
  enablePipeline,
  installExample,
  pipelineIdOf,
  runNow,
  sendToBot,
  toldBy,
  waitForRun,
  withMailbox,
  withTelegramBot,
  workerSeesBot,
} from "./support";

// M85-T2: Spending through the UI: installed from the gallery, two Budgets added (groceries 25, transport 50). On the
// bot (Telegram is a stand-in, src/test-telegram.ts): /spent 12.50 groceries; a café's receipt (a PDF) with /spent as
// its caption, its amount read from it; /spent with no amount, told so. The bank's emails (src/test-mail.ts): the
// same 12.50 merged into the one from Telegram, a 60.00 transport card its own. Month totals: groceries 12.50 (counted
// once), transport over its budget, told; told once.
test("Spending: /spent and a receipt kept, the bank's payment merged into yours; over a budget told once", async ({ page }) => {
  test.setTimeout(180_000);
  const appId = await installExample(page, "spending");
  const [fromTelegram, bank, totals] = await Promise.all(
    ["From Telegram", "Bank payments", "Month totals"].map((name) => pipelineIdOf(page, appId, name)),
  );
  for (const [category, amount] of [["groceries", "25"], ["transport", "50"]]) {
    await page.goto(`/a/${appId}/budget`);
    await page.getByTestId("add-entity").click();
    const add = page.getByTestId("add-form");
    await add.getByLabel("Category", { exact: true }).selectOption(category);
    await add.getByLabel("Each month", { exact: true }).fill(amount);
    await add.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: category })).toBeVisible();
  }

  await withTelegramBot(page, async () => {
    await enablePipeline(page, fromTelegram);
    try {
      await workerSeesBot(page);
      const told: string[] = [];
      for (const [text, file] of [
        ["/spent 12.50 groceries", undefined],
        ["/spent", { document: "spending-receipt", name: "receipt.pdf", mime: "application/pdf" }],
        ["/spent lunch", undefined],
      ] as const) {
        await sendToBot(page, text, file);
        told.push(await toldBy(page, fromTelegram, told.length + 1));
      }
      expect(told).toEqual([
        "Kept: 12.5 EUR, groceries (groceries)",
        "Kept: 23.4 EUR, Corner Cafe (other)",
        "I found no amount. Send /spent 12.50 lunch, or a receipt with /spent as its caption.",
      ]);
    } finally {
      await page.request.patch(`/api/pipelines/${fromTelegram}`, { data: { enabled: false } });
    }

    await withMailbox(page, "spending", async () => {
      await waitForRun(page, await runNow(page, bank), "DONE");
    });
    await page.goto(`/a/${appId}/expense`);
    const rows = page.getByTestId("entity-row");
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: "groceries" })).toContainText("Fresh Market");
    await expect(rows.filter({ hasText: "groceries" })).toContainText("both");
    await expect(rows.filter({ hasText: "Corner Cafe" }).getByRole("cell", { name: "other", exact: true })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Metro transport card" })).toContainText("transport");

    const tell = async () => {
      const run = await waitForRun(page, await runNow(page, totals), "DONE");
      return run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
    };
    expect(await tell()).toEqual(["Spending:\n💸 transport: 60 EUR this month, over its budget of 50"]);
    expect(await tell()).toEqual([]);
    await page.goto(`/a/${appId}/month_total`);
    const months = page.getByTestId("entity-row");
    await expect(months).toHaveCount(3);
    await expect(months.filter({ hasText: "groceries" })).toContainText("0.5");
  });
});
