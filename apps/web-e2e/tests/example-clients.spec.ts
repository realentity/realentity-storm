import { expect, test } from "@playwright/test";
import { enablePipeline, installExample, openProposal, pipelineIdOf, runNow, waitForRun, withMailbox } from "./support";

// M73-T6: Clients through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: an inquiry
// from a client's company and a job alert), a client added on its page; Inquiries run by hand: a scored lead, told;
// qualified and its client set on its form, Send proposal sending it to the client once approved; won, its invoice
// drafted; the invoice's amount set, sent, overdue, and its payment reminder sent once approved.
test("Clients: an inquiry scored into a lead, a proposal sent to its client, won into an invoice, a payment reminder sent", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await withMailbox(page, "clients", async () => {
    const appId = await installExample(page, "clients");
    const [inquiries, proposal, won, overdue, reminder] = await Promise.all(
      ["Inquiries", "Proposal", "Lead won", "Overdue invoices", "Payment reminder"].map((name) => pipelineIdOf(page, appId, name)),
    );
    const others = [proposal, won, reminder];
    const lastRun = async (pipelineId: string) => {
      await page.goto(`/pipelines/${pipelineId}`);
      await page.getByTestId("runs").getByRole("link").first().click();
      return page.url().split("/").pop()!;
    };
    const told = (run: Awaited<ReturnType<typeof waitForRun>>) =>
      run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
    try {
      for (const id of others) await enablePipeline(page, id);
      await page.goto(`/a/${appId}/client`);
      await page.getByTestId("add-entity").click();
      const add = page.getByTestId("add-form");
      await add.getByLabel("Name", { exact: true }).fill("Acme Ltd");
      await add.getByLabel("Email", { exact: true }).fill("jane@acme.example");
      await add.getByLabel("Company", { exact: true }).fill("Acme");
      await add.getByLabel("Rate", { exact: true }).fill("60");
      await add.getByLabel("Currency", { exact: true }).fill("EUR");
      await add.getByRole("button", { name: "Add" }).click();
      await expect(page.getByRole("heading", { name: "Acme Ltd" })).toBeVisible();

      // The inquiry a lead, scored and told; the job alert left out.
      const read = await waitForRun(page, await runNow(page, inquiries), "DONE");
      // Scored by llm.score against the work I take (the stand-in reads the score the summary gives).
      expect(told(read)).toEqual(["New lead (85): API integration project, from Jane Roe.\nAs it says."]);
      await page.goto(`/a/${appId}/lead`);
      const rows = page.getByTestId("entity-row");
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("4000.00 EUR");
      await expect(rows.first()).toContainText("85");

      // Qualified, its client set; the proposal to the client's address once approved.
      await rows.first().getByRole("button", { name: "Qualified", exact: true }).click();
      await expect(rows.first().getByRole("cell", { name: "Qualified", exact: true })).toHaveCount(1);
      await rows.first().getByRole("link", { name: "API integration project" }).click();
      await expect(page.getByTestId("entity-fields").first()).toContainText("Acme Ltd");
      const form = page.getByTestId("entity-form");
      // The Client picked among mine.
      await form.getByLabel("Client", { exact: true }).selectOption({ label: "Acme Ltd" });
      await form.getByRole("button", { name: "Save" }).click();
      await page.getByRole("button", { name: "Send proposal" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Send proposal" }).click();
      const proposing = await lastRun(proposal);
      await waitForRun(page, proposing, "WAITING_FOR_USER");
      await openProposal(page, "Proposal", "send", 1);
      await expect(page.getByTestId("payload")).toContainText("jane@acme.example");
      await expect(page.getByTestId("payload")).toContainText("Proposal: API integration project");
      await page.getByTestId("act").click();
      await page.getByTestId("act-confirm").click();
      await expect(page.getByTestId("decision")).toContainText("Approved");
      await waitForRun(page, proposing, "DONE");

      // Won: its invoice drafted, told.
      await page.goto(`/a/${appId}/lead`);
      await expect(rows.first().getByRole("cell", { name: "Proposal", exact: true })).toHaveCount(1);
      await rows.first().getByRole("button", { name: "Won", exact: true }).click();
      const drafted = await waitForRun(page, await lastRun(won), "DONE");
      expect(told(drafted)[0]).toMatch(
        /^Won: API integration project\. Invoice INV-\d{8}-\w{4} drafted, due \d{4}-\d{2}-\d{2}: set its amount on its page\.$/,
      );

      // The invoice: its amount set, sent; nothing overdue yet; then overdue by hand and a payment reminder sent.
      await page.goto(`/a/${appId}/invoice`);
      await expect(rows).toHaveCount(1);
      await rows.first().getByRole("link").first().click();
      const invoice = page.url();
      await page.getByTestId("entity-form").getByLabel("Amount", { exact: true }).fill("3800");
      await page.getByTestId("entity-form").getByRole("button", { name: "Save" }).click();
      await page.goto(`/a/${appId}/invoice`);
      await expect(rows.first()).toContainText("3800.00 EUR");
      await rows.first().getByRole("button", { name: "Sent", exact: true }).click();
      await expect(rows.first().getByRole("cell", { name: "Sent", exact: true })).toHaveCount(1);
      const checked = await waitForRun(page, await runNow(page, overdue), "DONE");
      expect(told(checked)).toEqual([]);
      await page.goto(`/a/${appId}/invoice`);
      await rows.first().getByRole("button", { name: "Overdue", exact: true }).click();
      await expect(rows.first().getByRole("cell", { name: "Overdue", exact: true })).toHaveCount(1);
      await page.goto(invoice);
      await page.getByRole("button", { name: "Payment reminder" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Payment reminder" }).click();
      const reminding = await lastRun(reminder);
      await waitForRun(page, reminding, "WAITING_FOR_USER");
      await openProposal(page, "Payment reminder", "send", 1);
      await expect(page.getByTestId("payload")).toContainText(/Payment reminder: invoice INV-/);
      await page.getByTestId("act").click();
      await page.getByTestId("act-confirm").click();
      const reminded = await waitForRun(page, reminding, "DONE");
      expect((reminded.steps.find((s) => s.stepKey === "send")!.output as { accepted: string[] }).accepted).toEqual(["jane@acme.example"]);
    } finally {
      for (const id of others) await page.request.patch(`/api/pipelines/${id}`, { data: { enabled: false } });
    }
  });
});
