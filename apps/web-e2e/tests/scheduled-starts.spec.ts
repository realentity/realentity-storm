import { expect, test } from "@playwright/test";
import { createPipeline, startRun, unique } from "./support";

// M73-T5: a flow.later pipeline's page lists its starts (M14-T3): pending ones to cancel, and how the others went.
test("a pipeline another starts later: its starts listed, one skipped while it was off, one started, one cancelled", async ({ page }) => {
  const name = unique("Reminder");
  const later = await createPipeline(
    page,
    `title: ${name}
trigger: { on: flow.later }
steps:
  - id: note
    type: test.wait
    with: { ms: 0 }
`,
  );
  const scheduler = await createPipeline(
    page,
    `title: ${unique("Remind me")}
app: ${later.app.acronym}
steps:
  - id: week
    type: flow.later
    with: { pipeline: ${later.acronym}, after: 7d, key: next-week }
  - id: now
    type: flow.later
    with: { pipeline: ${later.acronym}, after: 0m }
`,
  );

  await page.goto(`/pipelines/${later.pipelineId}`);
  const starts = page.getByTestId("scheduled-starts");
  await expect(starts).toContainText("Nothing scheduled: another pipeline's flow.later starts this one.");

  // While it is off, a start that falls due is skipped, saying why.
  const first = await startRun(page, scheduler.pipelineId);
  const rows = starts.locator(".list-group-item");
  // A skipped start starts no run, so nothing tells the page: it is looked at again.
  await expect(async () => {
    await page.reload();
    await expect(rows.filter({ hasText: "skipped" })).toContainText(`"${name}" isn't enabled`, { timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  const week = rows.filter({ hasText: "next-week" });
  await expect(week).toContainText("pending");
  await week.getByRole("link", { name: "scheduled by" }).click();
  await expect(page).toHaveURL(new RegExp(`/runs/${first.runId}$`));

  // On, the next one starts it.
  const enabled = await page.request.patch(`/api/pipelines/${later.pipelineId}`, { data: { enabled: true } });
  expect(enabled.status(), await enabled.text()).toBe(200);
  await startRun(page, scheduler.pipelineId);
  await page.goto(`/pipelines/${later.pipelineId}`);
  const started = rows.filter({ hasText: "started" });
  await expect(started).toHaveCount(1, { timeout: 20_000 });
  await expect(rows.filter({ hasText: "next-week" }).filter({ hasText: "pending" })).toHaveCount(1);

  await rows.filter({ hasText: "next-week" }).filter({ hasText: "pending" }).getByRole("button", { name: "Cancel" }).click();
  await expect(rows.filter({ hasText: "pending" })).toHaveCount(0);
  await expect(rows.filter({ hasText: "cancelled" }).first()).toContainText("next-week");

  await started.getByRole("link", { name: "the run" }).click();
  await expect(page.getByTestId("run-status")).toContainText("done", { timeout: 20_000 });
  await expect(page.getByRole("link", { name: new RegExp(name) }).first()).toBeVisible();
});
