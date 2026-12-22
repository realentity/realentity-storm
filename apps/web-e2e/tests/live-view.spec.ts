import { expect, test, type Page } from "@playwright/test";
import type { LiveView } from "@realentity/storm-shared";
import { createPipeline, startRun, unique } from "./support";

// M73-T5: the run page while a run works in the headed browser (docs/design.md §6), and Retry. The headed step is a
// stand-in (src/test-steps.ts: test.headed), the passwords made up; no VNC server runs, so the screen stays dark.

const live = async (page: Page, runId: string) => (await (await page.request.get(`/api/runs/${runId}/live`)).json()) as LiveView;

test("a headed run: watched with the view-only password, taken over, listed in the Inbox, continued", async ({ page }) => {
  const name = unique("Checkout");
  const pipeline = await createPipeline(
    page,
    `title: ${name}
steps:
  - id: checkout
    type: test.headed
    with: { seconds: 45 }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await page.goto(`/runs/${run.runId}`);
  await expect(page.getByTestId("run-status")).toContainText("running", { timeout: 20_000 });
  const view = page.getByTestId("live-view");
  await expect(view.getByTestId("take-over")).toBeVisible();
  expect(await live(page, run.runId)).toMatchObject({ available: true, active: true, control: false, password: "e2e-view-only" });

  await view.getByTestId("take-over").click();
  await expect(page.getByTestId("takeover-banner")).toContainText("You took over");
  await expect(page.getByTestId("takeover-banner")).toContainText("on shop.example");
  await expect(page.getByTestId("run-status")).toContainText("waiting for you");
  await expect(view.getByTestId("take-over")).toHaveCount(0);
  expect(await live(page, run.runId)).toMatchObject({ control: true, password: "e2e-full-control" });
  await expect(view.getByRole("textbox", { name: "Clipboard" })).toBeVisible();

  await page.goto("/inbox");
  const waiting = page.getByTestId("takeovers").getByRole("link", { name: new RegExp(name) });
  await expect(waiting).toContainText("taken over");
  await waiting.click();
  await expect(page).toHaveURL(new RegExp(`/runs/${run.runId}$`));

  await page.getByTestId("live-view").getByTestId("continue").click();
  await expect(page.getByTestId("run-status")).toContainText("done", { timeout: 20_000 });
  await expect(page.getByTestId("takeover-banner")).toHaveCount(0);
  await expect(page.getByTestId("live-view")).toContainText("not running");
  expect(await live(page, run.runId)).toMatchObject({ active: false, password: null });
  await page.getByTestId("timeline").locator("tr", { hasText: "test.headed" }).first().click();
  await expect(page.getByTestId("timeline")).toContainText('"handedBack": true');
  await page.goto("/inbox");
  await expect(page.getByTestId("takeovers").getByRole("link", { name: new RegExp(name) })).toHaveCount(0);
});

test("a page that needs the user: it says why and where, the Inbox lists it, Abort stops the run", async ({ page }) => {
  const name = unique("Checkout");
  const pipeline = await createPipeline(
    page,
    `title: ${name}
steps:
  - id: checkout
    type: test.headed
    with: { seconds: 5, needs: "A CAPTCHA" }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await page.goto("/inbox");
  const waiting = page.getByTestId("takeovers").getByRole("link", { name: new RegExp(name) });
  await expect(waiting).toContainText("A CAPTCHA", { timeout: 20_000 });
  await waiting.click();

  await expect(page.getByTestId("takeover-banner")).toContainText("It needs you: A CAPTCHA");
  await expect(page.getByTestId("takeover-banner")).toContainText("on shop.example");
  await expect(page.getByTestId("run-status")).toContainText("waiting for you");
  expect(await live(page, run.runId)).toMatchObject({ control: true, password: "e2e-full-control" });
  await page.getByTestId("live-view").getByTestId("abort").click();
  await expect(page.getByTestId("run-status")).toContainText("aborted", { timeout: 20_000 });
  await expect(page.getByTestId("run-summary")).toContainText("Aborted in the live view");
  // Stopped by the user, not failed: nothing to retry.
  await expect(page.getByTestId("retry")).toHaveCount(0);
  await page.goto("/inbox");
  await expect(page.getByTestId("takeovers").getByRole("link", { name: new RegExp(name) })).toHaveCount(0);
});

test("a failed run retried from its failed step: the step before it doesn't run again", async ({ page }) => {
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Job posts")}
steps:
  - id: words
    type: data.map
    with: { from: [{ word: "dotnet" }], expression: "$" }
  - id: find
    type: test.search
    with: { query: "${unique("once")}" }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await page.goto(`/runs/${run.runId}`);
  await expect(page.getByTestId("run-status")).toContainText("failed", { timeout: 20_000 });
  await expect(page.getByTestId("run-summary")).toContainText("this once");
  const retry = page.getByTestId("retry");
  await expect(retry).toContainText("Retry goes on from the failed step");

  await retry.getByRole("button", { name: "Retry from the failed step" }).click();
  await expect(page.getByTestId("run-status")).toContainText("done", { timeout: 20_000 });
  await expect(page.getByTestId("retry")).toHaveCount(0);
  await expect(page.getByTestId("timeline").locator("tr", { hasText: "data.map" })).toHaveCount(1);
});
