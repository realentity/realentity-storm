import { expect, type Page, test } from "@playwright/test";
import {
  enablePipeline,
  installExample,
  openGate,
  pdfWithText,
  pipelineIdOf,
  sendToBot,
  waitForRun,
  withMailbox,
  withTelegramBot,
  workerSeesBot,
} from "./support";
import { testDay } from "@realentity/storm-testing";

const date = testDay;
const now = new Date();
/** The 15th of last month, and that month's name, as the expense report names it. */
const lastMonth = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 15));
const lastMonthDay = lastMonth.toISOString().slice(0, 10);
const lastMonthName = lastMonth.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

// M73-T6: Papers through the UI: installed from the gallery, an email account and a Merchant added; a receipt added on
// its list with its PDF: read (the model is a stand-in, src/test-llm.ts, reading the PDF's text), its warranty's end in
// the calendar once approved, a claim to its merchant with the receipt once approved; last month's expense report to
// the accountant once its papers are picked and it is approved. A contract sent as a PDF with /paper on the bot: read,
// its reminder scheduled, its cancellation to its merchant once approved, its reminder cancelled once it is no contract.

async function addMerchant(page: Page, appId: string, name: string, email: string) {
  await page.goto(`/a/${appId}/merchant`);
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  await form.getByLabel("Name", { exact: true }).fill(name);
  await form.getByLabel("Email", { exact: true }).fill(email);
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
}

async function act(page: Page) {
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved");
}

/** A paper's button, asked first: its run's id. */
async function pressed(page: Page, button: string): Promise<string> {
  await page.getByRole("button", { name: button }).click();
  await page.getByRole("dialog").getByRole("button", { name: button }).click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  return page.url().split("/").pop()!;
}

async function turnedOn(page: Page, ids: string[], body: () => Promise<void>) {
  for (const id of ids) await enablePipeline(page, id);
  try {
    await body();
  } finally {
    for (const id of ids) await page.request.patch(`/api/pipelines/${id}`, { data: { enabled: false } });
  }
}

test("Papers: a receipt's PDF read, its warranty in the calendar, a claim with the receipt; last month's expense report", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withMailbox(page, "papers", async () => {
    const appId = await installExample(page, "papers");
    const ids = await Promise.all(
      ["Read a paper", "Warranty in calendar", "Warranty claim"].map((name) => pipelineIdOf(page, appId, name)),
    );
    const report = await pipelineIdOf(page, appId, "Expense report");
    await page.goto(`/pipelines/${report}`);
    const needs = page.getByTestId("needs-card");
    await needs.getByTestId("need-text-accountant").fill("accountant@books.example");
    await needs.getByRole("button", { name: "Save Your accountant's email address" }).click();
    await expect(needs.getByTestId("needs-missing")).toHaveCount(0);
    await addMerchant(page, appId, "Tech Store", "support@techstore.example");

    await turnedOn(page, ids, async () => {
      // A receipt added with its PDF: read, and what it says filled in.
      await page.goto(`/a/${appId}/paper`);
      await page.getByTestId("add-entity").click();
      const add = page.getByTestId("add-form");
      await add.getByLabel("Title", { exact: true }).fill("Laptop");
      const receipt = pdfWithText(
        `kind: receipt; merchant: Tech Store; amount: 1299.00; currency: EUR; date: ${lastMonthDay}; category: equipment; warranty_until: ${date(700)}`,
      );
      await add
        .getByLabel("Document", { exact: true })
        .setInputFiles({ name: "laptop-receipt.pdf", mimeType: "application/pdf", buffer: receipt });
      await expect(add.getByTestId("file-document").getByRole("link", { name: "laptop-receipt.pdf" })).toBeVisible();
      await add.getByRole("button", { name: "Add" }).click();
      await expect(page.getByRole("heading", { name: "Laptop" })).toBeVisible();
      const paper = page.url();
      const fields = page.getByTestId("entity-fields").first();
      await expect(fields).toContainText("Tech Store", { timeout: 20_000 });
      await expect(fields).toContainText("1299.00 EUR");
      await expect(fields).toContainText("equipment");

      // Its warranty's end, in the calendar once approved.
      await openGate(page, "Warranty in calendar", "event");
      await expect(page.getByTestId("payload")).toContainText("Warranty ends: Laptop");
      await expect(page.getByTestId("payload")).toContainText(`${date(700)}T09:00`);
      await act(page);

      // Its merchant chosen on its form: a claim with the receipt, once approved.
      await page.goto(paper);
      await page.getByTestId("entity-form").getByLabel("Write to", { exact: true }).selectOption({ label: "Tech Store" });
      await page.getByTestId("entity-form").getByRole("button", { name: "Save" }).click();
      // The merchant read from the receipt is shown already: wait for the one chosen to write to.
      await expect(page.getByTestId("entity-fields").first()).toContainText(/Write to\s*Tech Store/);
      const claim = await pressed(page, "Claim warranty");
      await waitForRun(page, claim, "WAITING_FOR_USER");
      await openGate(page, "Warranty claim", "send");
      await expect(page.getByTestId("payload")).toContainText("support@techstore.example");
      await expect(page.getByTestId("payload")).toContainText("Warranty claim: Laptop");
      await expect(page.getByText("laptop-receipt.pdf").first()).toBeVisible();
      await act(page);
      const claimed = await waitForRun(page, claim, "DONE");
      expect(claimed.steps.find((s) => s.stepKey === "send")!.status).toBe("DONE");
    });

    // Last month's expense report: the receipt picked, the email to the accountant approved.
    await page.goto(`/a/${appId}/paper`);
    const run = await pressed(page, "Expense report");
    await openGate(page, "Expense report", "pick");
    // With a Bills App installed (another test's), its bills of last month are listed too: only the receipt picked.
    const items = page.getByTestId("review-items").locator("label");
    await expect(items.filter({ hasText: "Laptop" })).toHaveCount(1);
    await page.getByRole("button", { name: "None" }).click();
    await items.filter({ hasText: "Laptop" }).getByRole("checkbox").check();
    await page.getByTestId("approve-selection").click();
    await expect(page.getByTestId("decision")).toBeVisible();
    await openGate(page, "Expense report", "send");
    const payload = page.getByTestId("payload");
    await expect(payload).toContainText("accountant@books.example");
    await expect(payload).toContainText(`Expenses for ${lastMonthName}`);
    await expect(payload).toContainText(`${lastMonthDay}  Tech Store  equipment  1,299.00 EUR`);
    await expect(payload).toContainText("Total: 1,299.00 EUR");
    await act(page);
    const sent = await waitForRun(page, run, "DONE");
    expect(sent.steps.find((s) => s.stepKey === "send")!.status).toBe("DONE");
  });
});

test("Papers: a contract sent with /paper read, its reminder scheduled; its cancellation sent once approved; the reminder cancelled", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withMailbox(page, "papers", async () => {
    const appId = await installExample(page, "papers");
    const ids = await Promise.all(
      ["From Telegram", "Read a paper", "Contract watch", "Cancel contract"].map((name) => pipelineIdOf(page, appId, name)),
    );
    const reminder = await pipelineIdOf(page, appId, "Contract reminder");
    await addMerchant(page, appId, "Gym Club", "members@gym.example");
    const starts = page.getByTestId("scheduled-starts").locator(".list-group-item");

    await withTelegramBot(page, () =>
      turnedOn(page, ids, async () => {
        // The contract's PDF with /paper: kept, then read.
        await workerSeesBot(page);
        await sendToBot(page, "/paper Gym membership", { document: "gym-contract", name: "gym-contract.pdf", mime: "application/pdf" });
        await expect
          .poll(async () => ((await (await page.request.get(`/api/runs?pipelineId=${ids[0]}`)).json()) as { runId: string }[]).length, {
            timeout: 20_000,
          })
          .toBe(1);
        const [{ runId }] = (await (await page.request.get(`/api/runs?pipelineId=${ids[0]}`)).json()) as { runId: string }[];
        const kept = await waitForRun(page, runId, "DONE");
        expect(kept.steps.find((s) => s.stepKey === "kept")!.input).toEqual({ text: "Kept: Gym membership. Reading it now." });
        await page.goto(`/a/${appId}/paper`);
        const row = page.getByTestId("entity-row").filter({ hasText: "Gym membership" });
        await expect(row).toContainText("Gym Club", { timeout: 20_000 });
        // Its end, due in 40 days.
        await expect(row).toContainText("in 40 d");
        await row.getByRole("link", { name: "Gym membership" }).click();
        const paper = page.url();
        await expect(page.getByTestId("entity-fields").first()).toContainText(/Notice \(days\)\s*30/);

        // Its notice runs out in less than two weeks: its reminder, soon.
        await page.goto(`/pipelines/${reminder}`);
        await expect(starts.filter({ hasText: "pending" })).toHaveCount(1, { timeout: 20_000 });
        await expect(starts.filter({ hasText: "pending" })).toContainText("contract:");

        // Cancelled to its merchant once approved.
        await page.goto(paper);
        await page.getByTestId("entity-form").getByLabel("Write to", { exact: true }).selectOption({ label: "Gym Club" });
        await page.getByTestId("entity-form").getByRole("button", { name: "Save" }).click();
        await expect(page.getByTestId("entity-fields").first()).toContainText(/Write to\s*Gym Club/);
        const cancel = await pressed(page, "Cancel contract");
        await waitForRun(page, cancel, "WAITING_FOR_USER");
        await openGate(page, "Cancel contract", "send");
        await expect(page.getByTestId("payload")).toContainText("members@gym.example");
        await expect(page.getByTestId("payload")).toContainText("Cancellation: Gym membership");
        await act(page);
        await waitForRun(page, cancel, "DONE");

        // No longer a contract: its reminder cancelled. Each change of the paper schedules it again under its key, the
        // one before cancelled, so how many were cancelled depends on how its changes came (M73-T8: two in CI).
        await page.goto(paper);
        await page.getByTestId("entity-form").getByLabel("Kind", { exact: true }).selectOption("other");
        await page.getByTestId("entity-form").getByRole("button", { name: "Save" }).click();
        await page.goto(`/pipelines/${reminder}`);
        await expect(starts.filter({ hasText: "cancelled" }).first()).toBeVisible({ timeout: 20_000 });
        await expect(starts.filter({ hasText: "pending" })).toHaveCount(0, { timeout: 20_000 });
      }),
    );
  });
});
