import { expect, test } from "@playwright/test";
import { enablePipeline, installExample, pipelineIdOf, runNow, waitForRun, withMailbox } from "./support";

// M73-T6: Subscriptions through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: a
// monthly one, a yearly one, a trial and a newsletter; next read, the monthly one dearer), Read emails run by hand: each
// kept with what it costs a month and told; the yearly one's renewal and the trial's end scheduled; the price rise told
// and on its page; Review from the list; How to cancel on the yearly one, its reminder cancelled.
test("Subscriptions: read from email, a month's cost each, reminders scheduled, a price rise told, reviewed, one cancelled", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await withMailbox(page, "subscriptions", async () => {
    const appId = await installExample(page, "subscriptions");
    const [read, watch, reminder, review, cancel] = await Promise.all(
      ["Read emails", "Renewal watch", "Renewal reminder", "Review", "How to cancel"].map((name) => pipelineIdOf(page, appId, name)),
    );
    const others = [watch, reminder, review, cancel];
    const told = (run: Awaited<ReturnType<typeof waitForRun>>, key: string) =>
      run.steps.filter((s) => s.stepKey === key && s.status === "DONE").map((s) => (s.input as { text: string }).text);
    try {
      for (const id of others) await enablePipeline(page, id);

      // Three subscriptions, each told; the digest isn't one.
      const first = await waitForRun(page, await runNow(page, read), "DONE");
      expect(told(first, "added").sort()).toEqual([
        "New subscription: CloudBox Family, 120 EUR (yearly), active.",
        "New subscription: Streamio Premium, 9.99 EUR (monthly), active.",
        "New subscription: TuneBox Solo, 5.99 EUR (monthly), trial.",
      ]);
      await page.goto(`/a/${appId}/subscription`);
      const rows = page.getByTestId("entity-row");
      await expect(rows).toHaveCount(3);
      // By stage, the trial first; what each costs a month (the yearly one a twelfth), the dearest first.
      await expect(rows).toHaveText([/^TuneBox/, /^CloudBox/, /^Streamio/]);
      await expect(rows.filter({ hasText: "CloudBox" })).toContainText("10.00 EUR");
      await expect(rows.filter({ hasText: "TuneBox" }).getByRole("cell", { name: "Trial", exact: true })).toHaveCount(1);

      // The yearly renewal and the trial's end, each a reminder ahead.
      await page.goto(`/pipelines/${reminder}`);
      const starts = page.getByTestId("scheduled-starts").locator(".list-group-item");
      await expect(starts.filter({ hasText: "pending" })).toHaveCount(2, { timeout: 20_000 });
      await expect(starts.filter({ hasText: "renewal:cloudbox" })).toContainText("pending");
      await expect(starts.filter({ hasText: "renewal:tunebox" })).toContainText("pending");

      // Streamio dearer: told, and its price history on its page.
      const second = await waitForRun(page, await runNow(page, read), "DONE");
      expect(told(second, "dearer")).toEqual(["Streamio costs more: 9.99 → 12.99 EUR (monthly)."]);
      await page.goto(`/a/${appId}/subscription`);
      await expect(rows.filter({ hasText: "Streamio" })).toContainText("12.99 EUR");
      await rows.filter({ hasText: "Streamio" }).getByRole("link", { name: "Streamio" }).click();
      await expect(page.getByRole("heading", { name: "Price", exact: true })).toBeVisible();

      // Review, from the list.
      await page.goto(`/a/${appId}/subscription`);
      await page.getByRole("button", { name: "Review" }).click();
      await page.goto(`/pipelines/${review}`);
      await page.getByTestId("runs").getByRole("link").first().click();
      const reviewed = await waitForRun(page, page.url().split("/").pop()!, "DONE");
      expect(told(reviewed, "tell")[0]).toMatch(/^Your subscriptions:\n\n.+/);

      // How to cancel CloudBox: the steps told, it is cancelling, its reminder cancelled.
      await page.goto(`/a/${appId}/subscription`);
      await rows.filter({ hasText: "CloudBox" }).getByRole("link", { name: "CloudBox" }).click();
      await page.getByRole("button", { name: "How to cancel" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "How to cancel" }).click();
      await expect(page.getByTestId("entity-stage")).toContainText("Cancelling", { timeout: 20_000 });
      await page.goto(`/pipelines/${reminder}`);
      await expect(starts.filter({ hasText: "renewal:cloudbox" })).toContainText("cancelled", { timeout: 20_000 });
      await expect(starts.filter({ hasText: "renewal:tunebox" })).toContainText("pending");
      await page.goto(`/pipelines/${cancel}`);
      await page.getByTestId("runs").getByRole("link").first().click();
      const cancelled = await waitForRun(page, page.url().split("/").pop()!, "DONE");
      expect(told(cancelled, "tell")[0]).toMatch(/^Cancelling CloudBox:\n\n.+/);
    } finally {
      for (const id of others) await page.request.patch(`/api/pipelines/${id}`, { data: { enabled: false } });
    }
  });
});
