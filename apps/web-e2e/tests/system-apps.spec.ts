import { expect, test } from "@playwright/test";
import { createPipeline, startRun, unique } from "./support";

// M77-T2b: Storm's own Apps on the Apps page, each opening its own page; the Daily digest page sets up its pipeline
test("Storm's own Apps open their pages; Daily digest sets up its pipeline", async ({ page }) => {
  await page.goto("/apps");
  const topics = page.getByTestId("app-card").filter({ hasText: "Storm's" }).filter({ hasText: "Topics" });
  await expect(topics).toBeVisible();
  await topics.click();
  await expect(page).toHaveURL(/\/topics$/);

  await page.goto("/apps");
  await page.getByTestId("app-card").filter({ hasText: "Daily digest" }).click();
  await expect(page).toHaveURL(/\/daily-digest$/);
  const card = page.getByTestId("daily-digest");
  await expect(card).toBeVisible();
  const pipelines = card.getByTestId("daily-digest-pipelines");
  // Another test may have set it up already: then it is listed.
  if (!(await pipelines.isVisible())) {
    await card.getByRole("button", { name: "Set up" }).click();
  }
  await expect(pipelines).toContainText("Daily digest: ");
  const link = pipelines.getByRole("link").first();
  const href = await link.getAttribute("href");
  await link.click();
  await expect(page).toHaveURL(new RegExp(`${href}$`));
});

// M73-T5: what the digest says, sent through the browser stack's Telegram stand-in (src/stack.ts). Other tests' runs
// are in it too: only what this one made is looked for.
test("the Daily digest says what ran, what waits for you and what to pick, what failed, and what the LLM cost", async ({ page }) => {
  const picks = unique("Digest picks");
  const review = await createPipeline(
    page,
    `title: ${picks}
steps:
  - id: posts
    type: test.search
    with: { query: digest }
  - id: more
    type: data.map
    with: { from: "{{posts.items}}", expression: "$" }
  - id: pick
    type: gate.review
    with: { items: "{{more.items}}", title: Which to answer }
`,
  );
  const failing = await createPipeline(
    page,
    `title: ${unique("Digest fails")}\nsteps:\n  - id: posts\n    type: test.search\n    with: { query: unreachable }\n`,
  );
  const waiting = await startRun(page, review.pipelineId);
  const failed = await startRun(page, failing.pipelineId);
  const status = async (runId: string) => ((await (await page.request.get(`/api/runs/${runId}`)).json()) as { status: string }).status;
  await expect.poll(() => status(waiting.runId), { timeout: 20_000 }).toBe("WAITING_FOR_USER");
  await expect.poll(() => status(failed.runId), { timeout: 20_000 }).toBe("FAILED");

  // Set up from its page (unless another test did), run by hand from the pipeline's.
  await page.goto("/daily-digest");
  const card = page.getByTestId("daily-digest");
  const pipelines = card.getByTestId("daily-digest-pipelines");
  await expect(card.getByRole("button", { name: "Set up" }).or(pipelines)).toBeVisible();
  if (await card.getByRole("button", { name: "Set up" }).isVisible()) await card.getByRole("button", { name: "Set up" }).click();
  await pipelines.getByRole("link").first().click();
  const digestId = /\/pipelines\/([0-9a-f-]{36})$/.exec(page.url())![1];
  const run = await startRun(page, digestId);
  await page.goto(`/runs/${run.runId}`);
  await expect(page.getByTestId("run-status")).toContainText("done", { timeout: 20_000 });

  const detail = (await (await page.request.get(`/api/runs/${run.runId}`)).json()) as {
    steps: { stepKey: string; output: { sent: boolean; text: string } }[];
  };
  const { sent, text } = detail.steps.find((s) => s.stepKey === "digest")!.output;
  expect(sent).toBe(true);
  const lines = text.split("\n");
  expect(lines[0]).toBe("Storm · last 24 h");
  expect(lines[1]).toMatch(/^Runs: \d+ \(.*\d+ failed.*\)$/);
  expect(lines.find((l) => l.startsWith("Waiting for you: "))).toContain(`${picks}: 1`);
  expect(lines).toContain(`• To pick in ${picks}: 2, best: Senior .NET; Lead .NET`);
  expect(lines).toContain("Failed:");
  expect(lines.at(-1)).toMatch(/^LLM: \$\d+\.\d{4} \(this month \$\d+\.\d{2}\)$/);
  // Its own run isn't among those it tells of.
  expect(text).not.toContain("Daily digest");
});
