import { expect, test } from "@playwright/test";
import { enablePipeline, installExample, openProposal, pipelineIdOf, runNow, waitForRun, withMailbox } from "./support";

const SUPPLIERS = [
  ["Cards Print", "print@cards.example"],
  ["Press House", "sales@press.example"],
  ["Slow Paper", "hello@slowpaper.example"],
];

// M73-T6: Quotes through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: two of the
// suppliers answer what is sent to them), three suppliers and a request added on its pages; Ask for quotes on the
// request, its emails approved; Read quotes reading the two answers into their quotes, side by side on the request; the
// cheaper accepted, the supplier told and the other two thanked, after approval.
test("Quotes: a request emailed to three suppliers, two answers read into quotes, the cheaper accepted and the others thanked", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await withMailbox(page, "quotes", async () => {
    const appId = await installExample(page, "quotes");
    const [ask, read, accept] = await Promise.all(
      ["Ask for quotes", "Read quotes", "Accept quote"].map((name) => pipelineIdOf(page, appId, name)),
    );
    try {
      for (const id of [ask, accept]) await enablePipeline(page, id);
      for (const [name, email] of SUPPLIERS) {
        await page.goto(`/a/${appId}/supplier`);
        await page.getByTestId("add-entity").click();
        const form = page.getByTestId("add-form");
        await form.getByLabel("Name", { exact: true }).fill(name);
        await form.getByLabel("Email", { exact: true }).fill(email);
        await form.getByLabel("Supplies", { exact: true }).fill("printing");
        await form.getByRole("button", { name: "Add" }).click();
        await expect(page.getByRole("heading", { name })).toBeVisible();
      }
      await page.goto(`/a/${appId}/request`);
      await page.getByTestId("add-entity").click();
      const form = page.getByTestId("add-form");
      await form.getByLabel("What", { exact: true }).fill("500 business cards");
      await form.getByLabel("Details", { exact: true }).fill("Two-sided, 350 g matte");
      // Each supplier picked in turn: the list grows by one each time.
      for (const [name] of SUPPLIERS) await form.getByLabel("Ask").selectOption({ label: name });
      await form.getByRole("button", { name: "Add" }).click();
      await expect(page.getByRole("heading", { name: "500 business cards" })).toBeVisible();
      const request = page.url();

      // Ask for quotes: the three emails approved together, then each supplier's quote asked.
      await page.getByRole("button", { name: "Ask for quotes" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Ask for quotes" }).click();
      await page.goto("/inbox");
      const batch = page.getByTestId("batch").filter({ hasText: "send" });
      await expect(batch.getByTestId("batch-item")).toHaveCount(3, { timeout: 20_000 });
      await batch.getByTestId("batch-approve").click();
      await page.goto(`/pipelines/${ask}`);
      await page.getByTestId("runs").getByRole("link").first().click();
      const asked = await waitForRun(page, page.url().split("/").pop()!, "DONE");
      const sent = asked.steps.filter((s) => s.stepKey === "send").map((s) => s.input as { to: string; subject: string; body: string });
      expect(sent.map((m) => m.to).sort()).toEqual(SUPPLIERS.map(([, email]) => email).sort());
      expect(sent[0].subject).toBe("Request for a quote: 500 business cards");
      expect(sent[0].body).toContain("Two-sided, 350 g matte");

      // The two answers read into their quotes, each told; the third still asked.
      const quoted = await waitForRun(page, await runNow(page, read), "DONE");
      const told = quoted.steps.filter((s) => s.stepKey === "tell").map((s) => (s.input as { text: string }).text);
      expect(told.sort()).toEqual([
        "A quote for 500 business cards from Cards Print: 120 EUR. Compare them on the request's page.",
        "A quote for 500 business cards from Press House: 95.5 EUR. Compare them on the request's page.",
      ]);
      await page.goto(request);
      const quotes = page.getByTestId("related-quote").getByTestId("related-row");
      await expect(quotes).toHaveCount(3);
      await expect(quotes.filter({ hasText: "Press House" })).toContainText("Payment within 30 days");
      await expect(quotes.filter({ hasText: "Slow Paper" }).getByRole("cell", { name: "Asked", exact: true })).toHaveCount(1);

      // The cheaper accepted: its supplier told, the other two thanked, once approved.
      await quotes.filter({ hasText: "Press House" }).getByRole("link", { name: "Press House" }).first().click();
      await page.getByRole("button", { name: "Accept" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Accept" }).click();
      await page.goto(`/pipelines/${accept}`);
      await page.getByTestId("runs").getByRole("link").first().click();
      const runId = page.url().split("/").pop()!;
      await waitForRun(page, runId, "WAITING_FOR_USER");
      // The acceptance first, then the two thanks together.
      await openProposal(page, "Accept quote", "accept", 1);
      await expect(page.getByTestId("payload")).toContainText("sales@press.example");
      await page.getByTestId("act").click();
      await page.getByTestId("act-confirm").click();
      await expect(page.getByTestId("decision")).toContainText("Approved");
      await page.goto("/inbox");
      const thanks = page.getByTestId("batch").filter({ hasText: "decline" });
      await expect(thanks.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
      await thanks.getByTestId("batch-approve").click();
      const done = await waitForRun(page, runId, "DONE");
      const mails = done.steps
        .filter((s) => s.stepKey === "accept" || s.stepKey === "decline")
        .map((s) => `${s.stepKey} ${(s.input as { to: string }).to}`);
      expect(mails.sort()).toEqual(["accept sales@press.example", "decline hello@slowpaper.example", "decline print@cards.example"]);
      await page.goto(request);
      await expect(quotes.filter({ hasText: "Press House" }).getByRole("cell", { name: "Accepted", exact: true })).toHaveCount(1);
      await expect(quotes.getByRole("cell", { name: "Declined", exact: true })).toHaveCount(2);
    } finally {
      for (const id of [ask, accept]) await page.request.patch(`/api/pipelines/${id}`, { data: { enabled: false } });
    }
  });
});
