import { createPrismaConnection } from "@realentity/storm-db";
import { expect, test } from "@playwright/test";
import { REPLIES, createPipeline, startRun, unique } from "./support";

const usage = (model: string, inputTokens: number, outputTokens: number, costUsd: number) => ({
  models: [model],
  calls: 1,
  inputTokens,
  outputTokens,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd,
});

test.describe("costs", () => {
  // M28-E1
  test("every run with its cost; a pipeline's steps by share; a run's steps; the report", async ({ page, context }) => {
    const name = unique("E1 costs");
    const pipeline = await createPipeline(page, REPLIES(name));
    const run = await startRun(page, pipeline.pipelineId);
    // What the worker records for LLM steps (the test steps call none).
    const db = createPrismaConnection();
    try {
      await db.client.step.createMany({
        data: [
          { runId: run.runId, stepKey: "classify", type: "llm.classify", status: "DONE", startedAt: new Date(), llmUsage: usage("claude-haiku-5-5", 2400, 40, 0.00026) },
          { runId: run.runId, stepKey: "draft", itemIndex: 0, type: "email.draftReply", status: "DONE", startedAt: new Date(), llmUsage: usage("claude-sonnet-5-5", 3100, 700, 0.0132) },
        ],
      });
    } finally {
      await db.close();
    }

    await page.goto("/costs");
    await page.getByLabel("Pipeline").selectOption({ label: name });
    await expect(page.getByTestId("costs-total")).toHaveText("$0.0135");

    const steps = page.getByTestId("costs-steps");
    await expect(steps.locator("tbody tr").first()).toContainText("draft");
    await expect(steps.locator("tbody tr").first()).toContainText("98%");
    await page.screenshot({ path: "test-results/costs-pipeline.png", fullPage: true });

    const row = page.getByTestId("costs-run").first();
    await expect(row).toContainText("$0.0135");
    await row.click();
    await expect(page.getByTestId("costs-runs")).toContainText("claude-sonnet-5-5");
    await page.screenshot({ path: "test-results/costs-run.png", fullPage: true });

    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByTestId("copy-report").click();
    await expect(page.getByText("Report copied")).toBeVisible();
    const report = await page.evaluate(() => navigator.clipboard.readText());
    expect(report).toContain(`### ${name}: 1 runs, $0.0135, $0.0135 per run`);
    expect(report).toContain("| draft | email.draftReply | claude-sonnet-5-5 | 1.0 | 3.1K | 700 | 0 | 0 | $0.0132 | 98% |");
  });

  // M73-T5: the window, the pipeline, dry runs and the order of the runs
  test("the window of 7, 30 or 90 days, one pipeline, dry runs left out, the runs by cost or newest first", async ({ page }) => {
    const name = unique("Filtered costs");
    const pipeline = await createPipeline(page, `title: ${name}\nsteps:\n  - id: search\n    type: test.search\n    with: { query: costs }\n`);
    const runs: string[] = [];
    for (let i = 0; i < 4; i++) runs.push((await startRun(page, pipeline.pipelineId)).runId);
    await expect
      .poll(async () => {
        const statuses = await Promise.all(runs.map(async (id) => ((await (await page.request.get(`/api/runs/${id}`)).json()) as { status: string }).status));
        return statuses.every((s) => s === "DONE");
      }, { timeout: 30_000 })
      .toBe(true);
    // Today; 10 days ago; 60 days ago; a dry run today. Each with what its LLM step cost.
    const day = 86_400_000;
    const seeded = [
      { startedAt: new Date(Date.now() - 60_000), costUsd: 0.01, dryRun: false },
      { startedAt: new Date(Date.now() - 10 * day), costUsd: 0.02, dryRun: false },
      { startedAt: new Date(Date.now() - 60 * day), costUsd: 0.04, dryRun: false },
      { startedAt: new Date(Date.now() - 120_000), costUsd: 0.005, dryRun: true },
    ];
    const db = createPrismaConnection();
    try {
      for (const [i, run] of seeded.entries()) {
        await db.client.run.update({ where: { runId: runs[i] }, data: { startedAt: run.startedAt, dryRun: run.dryRun } });
        await db.client.step.create({
          data: { runId: runs[i], stepKey: "score", type: "llm.score", status: "DONE", startedAt: run.startedAt, llmUsage: usage("claude-haiku-5-5", 1000, 50, run.costUsd) },
        });
      }
    } finally {
      await db.close();
    }

    await page.goto("/costs");
    await page.getByLabel("Pipeline").selectOption({ label: name });
    const total = page.getByTestId("costs-total");
    const rows = page.getByTestId("costs-run");
    // 30 days: today's two and the one of 10 days ago, the dearest first.
    await expect(total).toHaveText("$0.0350");
    await expect(rows.locator("td:last-child")).toHaveText(["$0.0200", "$0.0100", "$0.0050"]);
    await expect(rows.nth(2)).toContainText("dry run");
    await expect(page.getByTestId("costs-pipeline")).toContainText("3 (1 dry)");
    // Newest first.
    await page.getByRole("group", { name: "Sort" }).getByRole("button", { name: "Newest" }).click();
    await expect(rows.locator("td:last-child")).toHaveText(["$0.0100", "$0.0050", "$0.0200"]);

    // Without the dry run.
    await page.getByLabel("Dry runs").uncheck();
    await expect(total).toHaveText("$0.0300");
    await expect(rows).toHaveCount(2);
    await page.getByLabel("Dry runs").check();

    // 7 days: today's; 90: all four. The pipeline stays chosen.
    const window = page.getByRole("group", { name: "Window" });
    await window.getByRole("button", { name: "7 days" }).click();
    await expect(total).toHaveText("$0.0150");
    await expect(rows).toHaveCount(2);
    await window.getByRole("button", { name: "90 days" }).click();
    await expect(total).toHaveText("$0.0750");
    await expect(rows).toHaveCount(4);
    await expect(page.getByLabel("Pipeline")).toHaveValue(pipeline.pipelineId);

    // All pipelines again: this one's among them.
    await page.getByLabel("Pipeline").selectOption({ label: "All pipelines" });
    await expect(rows.filter({ hasText: name })).toHaveCount(4);
  });
});
