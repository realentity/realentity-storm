import { expect, test } from "@playwright/test";
import { enablePipeline, installExample, pipelineIdOf, waitForRun, withMailbox } from "./support";

// M73-T6: Follow-ups through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: in its
// Sent folder two emails nobody answered, one answered, one too recent, one to a no-reply address), Nudge now from the
// list: the two waiting listed, a nudge drafted for each in its thread; one approved and sent, the other unticked and
// snoozed, its wake scheduled; then dropped.
test("Follow-ups: the emails nobody answered listed, a nudge drafted for each, one sent and the other snoozed, then dropped", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await withMailbox(page, "follow", async () => {
    const appId = await installExample(page, "follow-ups");
    const [nudge, snooze, wake] = await Promise.all(["Follow-ups", "Snooze", "Wake"].map((name) => pipelineIdOf(page, appId, name)));
    try {
      for (const id of [snooze, wake]) await enablePipeline(page, id);

      await page.goto(`/a/${appId}/follow_up`);
      await page.getByRole("button", { name: "Nudge now" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Nudge now" }).click();
      await page.goto(`/pipelines/${nudge}`);
      await page.getByTestId("runs").getByRole("link").first().click();
      const runId = page.url().split("/").pop()!;
      const waiting = await waitForRun(page, runId, "WAITING_FOR_USER");
      // The longest waiting first; answered, too recent and no-reply ones left out.
      const drafts = waiting.steps.filter((s) => s.stepKey === "draft").map((s) => s.output as { subject: string; body: string });
      expect(drafts.map((d) => d.subject)).toEqual(["Re: Proposal for the new website", "Re: Notes from our call"]);
      expect(drafts[0].body).toContain('"Proposal for the new website"');
      await page.goto(`/a/${appId}/follow_up`);
      const rows = page.getByTestId("entity-row");
      await expect(rows).toHaveCount(2);
      await expect(rows.filter({ hasText: "ana@agency.example" })).toContainText("8");

      // Ana's nudge approved, Carl's unticked.
      await page.goto("/inbox");
      const batch = page.getByTestId("batch").filter({ hasText: "send" });
      await expect(batch.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
      await expect(batch.getByTestId("batch-item").first()).toContainText("ana@agency.example");
      await batch.getByLabel("Approve #2").uncheck();
      for (const tick of await batch.getByTestId("batch-from-data-tick").all()) await tick.check();
      await batch.getByTestId("batch-approve").click();
      const run = await waitForRun(page, runId, "DONE");
      const sent = run.steps
        .filter((s) => s.stepKey === "send" && s.status === "DONE")
        .map((s) => s.input as { to: string; inReplyTo: string });
      expect(sent).toEqual([expect.objectContaining({ to: "ana@agency.example", inReplyTo: "<proposal@me.example>" })]);

      await page.goto(`/a/${appId}/follow_up`);
      await expect(rows.filter({ hasText: "ana@agency.example" }).getByRole("cell", { name: "Nudged", exact: true })).toHaveCount(1);
      const carl = rows.filter({ hasText: "carl@studio.example" });
      await expect(carl.getByRole("cell", { name: "Snoozed", exact: true })).toHaveCount(1);
      // Snoozed: it waits again in two weeks.
      await page.goto(`/pipelines/${wake}`);
      const starts = page.getByTestId("scheduled-starts").locator(".list-group-item");
      await expect(starts.filter({ hasText: "pending" })).toHaveCount(1, { timeout: 20_000 });
      await expect(starts.filter({ hasText: "pending" })).toContainText("snooze:<notes@me.example>");

      // Dropped instead.
      await page.goto(`/a/${appId}/follow_up`);
      await carl.getByRole("button", { name: "Dropped", exact: true }).click();
      await expect(carl.getByRole("cell", { name: "Dropped", exact: true })).toHaveCount(1);
    } finally {
      for (const id of [snooze, wake]) await page.request.patch(`/api/pipelines/${id}`, { data: { enabled: false } });
    }
  });
});
