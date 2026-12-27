import { expect, test } from "@playwright/test";
import { enablePipeline, installExample, pipelineIdOf, runNow, waitForRun, withMailbox } from "./support";

// M73-T6: Orders through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: an order's
// confirmation, its shipping notice and its delivery, a read each), Read orders run by hand: the Order moving forward
// with each email, told; delivered, its return reminder scheduled; Return it on its page drafting the request, the
// Order returning and its reminder cancelled.
test("Orders: one order through its emails, its return reminder scheduled once delivered, Return it drafting the request and cancelling it", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await withMailbox(page, "orders", async () => {
    const appId = await installExample(page, "orders");
    const [read, window, reminder, request] = await Promise.all(
      ["Read orders", "Return window", "Return reminder", "Return request"].map((name) => pipelineIdOf(page, appId, name)),
    );
    const others = [window, reminder, request];
    try {
      for (const id of others) await enablePipeline(page, id);
      const rows = page.getByTestId("entity-row");
      const told = async () => {
        const run = await waitForRun(page, await runNow(page, read), "DONE");
        return run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
      };

      // The confirmation: a new Order, ordered; the newsletter isn't one.
      await told();
      await page.goto(`/a/${appId}/order`);
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("Run Shop");
      await expect(rows.first()).toContainText("Running shoes and 2 T-shirts");
      await expect(rows.first()).toContainText("89.90 EUR");
      await expect(rows.first().getByRole("cell", { name: "Ordered", exact: true })).toHaveCount(1);

      // Shipped, with its tracking; then delivered, with 14 days to return it.
      expect(await told()).toEqual(["Run Shop order 5512: shipped. Running shoes and 2 T-shirts"]);
      expect(await told()).toEqual(["Run Shop order 5512: delivered. Running shoes and 2 T-shirts"]);
      await page.goto(`/a/${appId}/order`);
      await expect(rows).toHaveCount(1);
      await expect(rows.first().getByRole("cell", { name: "Delivered", exact: true })).toHaveCount(1);
      await rows.first().getByRole("link", { name: "Run Shop" }).click();
      const fields = page.getByTestId("entity-fields");
      await expect(fields.first()).toContainText("5512");
      await expect(page.getByRole("link", { name: "track.example/AB123", exact: true })).toHaveAttribute(
        "href",
        "https://track.example/AB123",
      );
      const order = page.url();

      // Its return reminder, scheduled three days before the window closes.
      await page.goto(`/pipelines/${reminder}`);
      const starts = page.getByTestId("scheduled-starts").locator(".list-group-item");
      await expect(starts.filter({ hasText: "pending" })).toHaveCount(1, { timeout: 20_000 });
      await expect(starts.filter({ hasText: "pending" })).toContainText("return:runshop.example/5512");

      // Return it: the request drafted and told, the Order returning, the reminder cancelled.
      await page.goto(order);
      await page.getByRole("button", { name: "Return it" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Return it" }).click();
      await expect(page.getByTestId("entity-stage")).toContainText("Returning", { timeout: 20_000 });
      await page.goto(`/pipelines/${reminder}`);
      await expect(starts.filter({ hasText: "cancelled" })).toHaveCount(1, { timeout: 20_000 });
      await expect(starts.filter({ hasText: "pending" })).toHaveCount(0);
      await page.goto(`/pipelines/${request}`);
      await page.getByTestId("runs").getByRole("link").first().click();
      const run = await waitForRun(page, page.url().split("/").pop()!, "DONE");
      const [text] = run.steps.filter((s) => s.stepKey === "tell").map((s) => (s.input as { text: string }).text);
      expect(text).toMatch(/^Returning Run Shop order 5512\. A request to send them:\n\n.+/);
    } finally {
      for (const id of others) await page.request.patch(`/api/pipelines/${id}`, { data: { enabled: false } });
    }
  });
});
