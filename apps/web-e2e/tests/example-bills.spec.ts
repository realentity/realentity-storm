import { expect, test } from "@playwright/test";
import { installExample, pipelineIdOf, runNow, waitForRun, withMailbox } from "./support";

// M73-T6: Bills through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: the water
// company's bill each read, then one with a PDF, an offer and a receipt), Read bills run by hand three times: the bills
// kept, their reminders approved, the water bill above the usual told; two marked paid; Bills due soon telling the one due.
test("Bills: bills read from email and a PDF, reminders approved, one above the usual told; marked paid; the ones due soon told", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withMailbox(page, "bills", async () => {
    const appId = await installExample(page, "bills");
    const read = await pipelineIdOf(page, appId, "Read bills");
    const readBills = async (status: string) => {
      const runId = await runNow(page, read);
      return { runId, run: await waitForRun(page, runId, status) };
    };
    // Two water bills, a read each, with no due date: nothing to remind of, the usual amount learned.
    for (const n of [1, 2]) {
      const { run } = await readBills("DONE");
      expect(run.steps.find((s) => s.stepKey === "save")!.output).toMatchObject({ created: 1 });
      expect(
        run.steps.some((s) => s.stepKey === "jump" && s.status === "DONE"),
        `read ${n}`,
      ).toBe(false);
    }
    const { runId } = await readBills("WAITING_FOR_USER");

    // The four bills, kept by month; the offer and the receipt aren't bills.
    await page.goto(`/a/${appId}/bill`);
    const rows = page.getByTestId("entity-row");
    await expect(rows).toHaveCount(4);
    await expect(rows.filter({ hasText: "City Power" })).toContainText("84.20");
    await expect(rows.filter({ hasText: "City Power" })).toContainText("P-1101");
    await expect(rows.filter({ hasText: "W-1026" })).toContainText("45.00");

    // The reminders, three days before each is due, approved together.
    await page.goto("/inbox");
    const batch = page.getByTestId("batch").filter({ hasText: "remind" });
    await expect(batch.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
    await batch.getByTestId("batch-approve").click();
    const run = await waitForRun(page, runId, "DONE");
    const told = run.steps.filter((s) => s.stepKey === "jump" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
    expect(told).toEqual(["Bills higher than usual:\nWater Works: 45.00 EUR, 50% above the usual 30.00 (2026-10)"]);
    const reminders = run.steps.filter((s) => s.stepKey === "remind").map((s) => (s.input as { title: string }).title);
    expect(reminders).toContain("Pay City Power: 84.20 EUR");

    // The two old water bills paid; due soon tells the power bill, due in two days.
    await page.goto(`/a/${appId}/bill`);
    for (const [reference, month] of [
      ["W-0826", "2026-08"],
      ["W-0926", "2026-09"],
    ]) {
      await rows.filter({ hasText: reference }).getByRole("button", { name: "Paid", exact: true }).click();
      await expect(rows.filter({ hasText: reference }).getByRole("cell", { name: "Paid", exact: true })).toHaveCount(1);
      // Its month's unpaid total: none.
      await expect(page.getByTestId("entity-group").filter({ hasText: month })).toContainText(/Unpaid:\s*—/);
    }
    const soon = await waitForRun(page, await runNow(page, await pipelineIdOf(page, appId, "Bills due soon")), "DONE");
    const [text] = soon.steps.filter((s) => s.stepKey === "tell").map((s) => (s.input as { text: string }).text);
    expect(text).toMatch(/^Bills:\n• City Power: 84\.20 EUR, due \d{4}-\d{2}-\d{2}$/);

    // Another read finds nothing new.
    const { run: again } = await readBills("DONE");
    expect((again.steps.find((s) => s.stepKey === "fetch")!.output as { messages: unknown[] }).messages).toHaveLength(0);
  });
});
