import { expect, test } from "@playwright/test";
import { createPipeline, startRun, unique } from "./support";

// M75-T4: Settings → Outside systems: what the steps reached, who uses it, whether it works
test("the outside systems a run reached: one that works, one that can't be reached, and its requests", async ({ page }) => {
  const id = Date.now().toString(36);
  const working = `https://feeds-${id}.example.com`;
  const down = `https://bills-${id}.invalid`;
  const title = unique("Reader");
  const pipeline = await createPipeline(
    page,
    `title: ${title}
policy: { allowedDomains: [feeds-${id}.example.com, bills-${id}.invalid] }
steps:
  - id: feed
    type: http.fetch
    with: { url: "${working}/releases.atom?token=made-up-token-1" }
  - id: bills
    type: http.fetch
    with: { url: "${down}/bills" }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await page.goto(`/runs/${run.runId}`);
  await expect(page.getByTestId("timeline").locator("tr", { hasText: "bills" }).getByTestId("failure-kind")).toBeVisible({ timeout: 20_000 });

  await page.goto("/settings");
  await page.getByTestId("settings-outside").click();
  const system = (connection: string) => page.locator(`[data-testid="outside-system"][data-connection="${connection}"]`);
  await expect(system(working).getByTestId("outside-used-by").locator(`a[href="/pipelines/${pipeline.pipelineId}"]`)).toHaveText(title);
  await expect(system(working).getByTestId("outside-last-failure")).toHaveText("none");
  await expect(system(working).getByTestId("outside-failures")).toHaveText("0");
  await expect(system(down).getByTestId("outside-last-worked")).toHaveText("never, in 30 days");
  await expect(system(down).getByTestId("outside-last-failure")).toContainText("Can't reach it");
  await expect(system(down).getByTestId("outside-failures")).toHaveText("1");

  // Opened: its requests, never the query.
  await system(working).click();
  const requests = page.getByTestId("outside-request");
  await expect(requests).toHaveCount(1);
  await expect(requests).toContainText("GET /releases.atom");
  await expect(requests).toContainText(title);
  await expect(page.getByTestId("outside-systems")).not.toContainText("made-up-token-1");
  // The last failure links to its run.
  await system(down).getByTestId("outside-last-failure").getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/runs/${run.runId}$`));
});
