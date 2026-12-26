import { expect, test } from "@playwright/test";
import { REPLIES, createPipeline, startRun, unique } from "./support";

test.describe("pipelines", () => {
  // M3-E1
  test("paste YAML → review → dry run → save v1 → enable", async ({ page }) => {
    const name = unique("E1 replies");
    await page.goto("/pipelines/new");
    await page.getByTestId("pipeline-tab-yaml").click();
    await page.getByTestId("pipeline-source").fill(REPLIES(name, '{ schedule: "0 8 * * 1-5", tz: Europe/Sofia }'));
    // M77-T3a: a new one that names no App goes into a new App of its own, titled as it, made with its first dry run.
    await page.getByTestId("pipeline-tab-cards").click();
    await expect(page.getByTestId("pipeline-app").locator("option:checked")).toHaveText("in a new App of its own");
    await page.getByTestId("pipeline-tab-yaml").click();

    await page.getByTestId("check").click();
    await expect(page.getByTestId("policy-summary")).toContainText(
      "reply (test.send) acts outside Storm, once per item; it waits for your approval at replyGate.",
    );
    await expect(page.getByTestId("policy-summary")).toContainText("reply.to (recipient) must come from {{item.recruiter}}");
    await expect(page.getByTestId("step-graph")).toContainText("replyGate");
    await expect(page.getByText("On schedule 0 8 * * 1-5 (Europe/Sofia)")).toBeVisible();

    await page.getByTestId("dry-run").click();
    const dryRun = page.getByTestId("dry-run-status");
    await expect(dryRun).toContainText("done");
    await expect(dryRun).toContainText("Would act: reply #1 → ana@acme.test");
    await expect(dryRun).toContainText("Would act: reply #2 → bob@other.test");

    await page.getByTestId("save").click();
    await expect(page).toHaveURL(/\/pipelines\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { name })).toBeVisible();
    await expect(page.getByTestId("versions")).toContainText("v1");
    const apps = (await (await page.request.get("/api/apps")).json()) as { name: string; pipelines: { name: string }[] }[];
    // One App: the dry run made it, the save went to it.
    expect(apps.filter((a) => a.name === name).map((a) => a.pipelines.map((p) => p.name))).toEqual([[name]]);
    // The dry run previewed the draft that became v1, so it stays with v1.
    await expect(page.getByTestId("runs")).toContainText("dry-run");

    // M17-E1: what it cost: the dry run, and per month on its schedule (weekdays at 8).
    await expect(page.getByTestId("pipeline-cost")).toContainText("Runs1 (1 dry)");
    await expect(page.getByTestId("cost-per-month")).toContainText(/≈ \$0 \(2\d runs\)/);

    // The switch shows the saved state: it turns on once the api has enabled the pipeline. A schedule asks first,
    // with what it would cost a month.
    const enable = page.getByTestId("enable-pipeline");
    await enable.click();
    await expect(page.getByText(/It runs 2\d times in the next 30 days/)).toBeVisible();
    await page.getByTestId("confirm-enable").click();
    await expect(enable).toBeChecked();
    await page.reload();
    await expect(page.getByTestId("enable-pipeline")).toBeChecked();
  });

  // M3-E4
  test("saving v2 shows the diff against v1; runs reference their version", async ({ page }) => {
    const name = unique("E4 replies");
    const pipeline = await createPipeline(page, REPLIES(name));
    await startRun(page, pipeline.pipelineId);

    await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);
    await page.getByTestId("pipeline-tab-yaml").click();
    const source = page.getByTestId("pipeline-source");
    await expect(source).toHaveValue(/query: dotnet/);
    await source.fill((await source.inputValue()).replace("query: dotnet", "query: golang"));
    await page.getByTestId("check").click();
    const diff = page.getByTestId("version-diff");
    await expect(diff).toContainText("Changes against v1");
    await expect(diff).toContainText('step search with.query: "dotnet" → "golang"');
    await expect(diff.locator("li")).toHaveCount(1);

    await page.getByTestId("save").click();
    await expect(page.getByTestId("versions")).toContainText("v2");
    await expect(page.getByTestId("versions")).toContainText("step search: with.query");

    await page.getByTestId("run-now").click();
    await expect(page).toHaveURL(/\/runs\//);
    await expect(page.getByRole("link", { name: `${name} · v2` })).toBeVisible();

    await page.goto(`/history?pipelineId=${pipeline.pipelineId}`);
    const rows = page.getByTestId("runs").locator("tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("v2");
    await expect(rows.nth(1)).toContainText("v1");

    await page.goto(`/history?pipelineId=${pipeline.pipelineId}&version=1`);
    await expect(page.getByTestId("runs").locator("tbody tr")).toHaveCount(1);
  });
  // A failed run says why: in History, at the top of the run, and in full under its step
  test("a failed run shows the failed step and its error", async ({ page }) => {
    const pipeline = await createPipeline(page, REPLIES(unique("Failing search")).replace("query: dotnet", "query: unreachable"));
    const run = await startRun(page, pipeline.pipelineId);
    const reason = "search: The job board answered 503";

    await page.goto(`/runs/${run.runId}`);
    await expect(page.getByTestId("run-summary")).toContainText(reason);
    await page.getByTestId("timeline").locator("tr", { hasText: "test.search" }).click();
    await expect(page.getByTestId("step-error")).toContainText("The job board answered 503");

    await page.goto(`/history?pipelineId=${pipeline.pipelineId}&status=FAILED`);
    await expect(page.getByTestId("runs").locator("tbody tr")).toContainText(reason);
  });
  // A failure is noticed without opening each pipeline: on the menu, in the list of pipelines, under one filter
  test("a failed run: a count on History until it is opened, its status in the pipelines list, the Has failures filter", async ({ page }) => {
    const name = unique("Noticed failure");
    const pipeline = await createPipeline(page, REPLIES(name).replace("query: dotnet", "query: unreachable"));
    const run = await startRun(page, pipeline.pipelineId);
    await page.goto(`/runs/${run.runId}`);
    await expect(page.getByTestId("run-summary")).toBeVisible();

    await page.goto("/pipelines");
    await expect(page.getByTestId("history-failures")).toBeVisible();
    const row = page.getByTestId("pipeline-row").filter({ hasText: name });
    await expect(row.getByTestId("pipeline-last-run")).toContainText("failed");
    await expect(row.getByTestId("pipeline-last-run").getByRole("link")).toHaveAttribute("href", `/runs/${run.runId}`);
    // M77-T3c2: made alone, it is in a small App of its own: listed under that App's heading.
    await page.getByTestId("pipelines-search").fill(name);
    await expect(page.getByTestId("pipelines-group").filter({ hasText: name })).toBeVisible();
    await page.getByTestId("pipelines-search").fill("");

    await page.getByRole("link", { name: /History/ }).click();
    await expect(page.getByTestId("history-failures")).toHaveCount(0);
    await page.getByLabel("Status").selectOption("failures");
    await expect(page).toHaveURL(/status=failures/);
    await expect(page.getByTestId("runs").locator("tbody tr", { hasText: name })).toBeVisible();

    await page.goto("/pipelines");
    await expect(page.getByTestId("pipeline-row").first()).toBeVisible();
    await expect(page.getByTestId("history-failures")).toHaveCount(0);
  });
  // M12-E1
  test("a webhook pipeline: create its address, see the secret once, rotate it", async ({ page }) => {
    const name = unique("E1 hook");
    const pipeline = await createPipeline(page, REPLIES(name, "{ webhook: hmac-sha256 }"));
    await page.goto(`/pipelines/${pipeline.pipelineId}`);
    await expect(page.getByText("On a webhook call (HMAC-SHA256 signature), while enabled.")).toBeVisible();

    const card = page.getByTestId("webhook");
    await expect(card).toContainText("No address yet");
    await page.getByTestId("webhook-rotate").click();
    await expect(page.getByTestId("webhook-address")).toContainText(/\/hooks\/[A-Za-z0-9_-]{43}$/);
    const first = await page.getByTestId("webhook-secret").locator("code").innerText();
    const address = await page.getByTestId("webhook-address").innerText();

    await page.reload();
    await expect(page.getByTestId("webhook-address")).toHaveText(address);
    await expect(page.getByTestId("webhook-secret")).toHaveCount(0);

    await page.getByTestId("webhook-rotate").click();
    await expect(page.getByTestId("webhook-secret").locator("code")).not.toHaveText(first);
    await expect(page.getByTestId("webhook-address")).toHaveText(address);
  });
  // A long pipeline's graph wraps onto the next row: every stage is in sight, none cut at the card's edge
  test("a pipeline of nine stages: its graph wraps inside the card, the last stage in sight", async ({ page }) => {
    const steps = Array.from({ length: 9 }, (_, n) => ({
      id: `stage${n + 1}`,
      type: "test.search",
      with: { query: n === 0 ? "dotnet" : `after {{stage${n}.items}}` },
    }));
    const pipeline = await createPipeline(page, JSON.stringify({ title: unique("Long graph"), steps }));
    await page.goto(`/pipelines/${pipeline.pipelineId}`);
    const graph = page.getByTestId("step-graph");
    await expect(graph).toContainText("stage9");
    const fits = await graph.evaluate((el) => el.scrollWidth <= el.clientWidth);
    expect(fits).toBe(true);
    const box = (await graph.boundingBox())!;
    const last = (await graph.getByText("stage9", { exact: true }).boundingBox())!;
    expect(last.y).toBeGreaterThan(box.y + 40); // on a later row than the first stage
    expect(last.x + last.width).toBeLessThanOrEqual(box.x + box.width);
  });
});
