import { expect, test } from "@playwright/test";
import { TEST_TIME_ZONE } from "@realentity/storm-testing";
import { openProposal, REPLIES, createPipeline, startRun, unique } from "./support";

/** A day as the date inputs give it (YYYY-MM-DD), in the browser's zone; `days` from today. */
const day = (days: number) => new Date(Date.now() + days * 86_400_000).toLocaleDateString("en-CA", { timeZone: TEST_TIME_ZONE });

// M73-T5: History's From / To and Target filters, and what it says when nothing matches.
test("History by dates and by target: a run of today is in today's range, its recipient finds it, nothing else does", async ({ page }) => {
  const name = unique("Dated replies");
  const pipeline = await createPipeline(page, REPLIES(name));
  const run = await startRun(page, pipeline.pipelineId);
  // The target is a proposal's: the run's first reply waits at its gate.
  await openProposal(page, name, "reply", 1);

  await page.goto(`/history?pipelineId=${pipeline.pipelineId}`);
  const rows = page.getByTestId("runs").locator("tbody tr");
  await expect(rows).toHaveCount(1);

  await page.getByLabel("From").fill(day(1));
  await expect(page.getByText("No runs match.")).toBeVisible();
  await expect(page.getByTestId("runs")).toHaveCount(0);
  await page.getByLabel("From").fill(day(0));
  await expect(rows).toHaveCount(1);
  await page.getByLabel("To").fill(day(-1));
  await expect(page.getByText("No runs match.")).toBeVisible();
  await page.getByLabel("To").fill(day(0));
  await expect(rows).toHaveCount(1);
  await expect(page).toHaveURL(new RegExp(`from=${day(0)}&to=${day(0)}|to=${day(0)}.*from=${day(0)}`));

  const target = page.getByLabel("Target");
  await target.fill("nobody.test");
  await target.press("Enter");
  await expect(page.getByText("No runs match.")).toBeVisible();
  await target.fill("ACME.test");
  await target.press("Enter");
  await expect(rows).toHaveCount(1);
  await rows.first().getByRole("link").first().click();
  await expect(page).toHaveURL(new RegExp(`/runs/${run.runId}$`));
});
