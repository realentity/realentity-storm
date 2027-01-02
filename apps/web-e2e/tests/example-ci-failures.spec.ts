import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { addCredentialForNeed, enablePipeline, installExample, openGate, pipelineIdOf, waitForRun } from "./support";

// M84-T5: CI failures through the UI: installed from the gallery, its GitHub token chosen on its page, its webhook's
// address and secret made on its pipeline's page; GitHub's calls signed with the secret, as GitHub signs them: a push
// (nothing kept), a run that succeeded (nothing), a run that failed (GitHub's API is a stand-in, src/test-steps.ts: its
// failed job and that job's annotation). The failure kept with its failed job, its annotation and a likely cause, and
// told; then an issue for it, from its page, once acted on.
test("CI failures: a failed run's job and annotation read, its cause said and told; other calls ignored; an issue once approved", async ({ page }) => {
  test.setTimeout(120_000);
  const appId = await installExample(page, "ci-failures");
  await addCredentialForNeed(page, "github", "github_pat_made-up-e2e");
  const hook = await pipelineIdOf(page, appId, "CI failure");
  await enablePipeline(page, hook);
  try {
    await page.getByTestId("webhook-rotate").click();
    const address = await page.getByTestId("webhook-address").innerText();
    const secret = await page.getByTestId("webhook-secret").locator("code").innerText();
    const runs = async () => ((await (await page.request.get(`/api/runs?pipelineId=${hook}`)).json()) as { runId: string }[]).length;
    const call = async (event: string, body: Record<string, unknown>) => {
      const raw = JSON.stringify(body);
      const signature = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
      const before = await runs();
      const sent = await page.request.post(`/api/hooks/${/\/hooks\/([A-Za-z0-9_-]{43})$/.exec(address)![1]}`, {
        headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": signature },
        data: raw,
      });
      expect(sent.status()).toBe(202);
      await expect.poll(runs, { timeout: 20_000 }).toBe(before + 1);
      const [latest] = (await (await page.request.get(`/api/runs?pipelineId=${hook}`)).json()) as { runId: string }[];
      return waitForRun(page, latest.runId, "DONE");
    };
    const workflowRun = (conclusion: string) => ({
      action: "completed",
      repository: { full_name: "acme/shop" },
      workflow_run: {
        id: 77,
        name: "CI",
        head_branch: "main",
        head_commit: { message: "Cart: count the items once" },
        html_url: "https://code.example/acme/shop/actions/runs/77",
        updated_at: new Date().toISOString(),
        conclusion,
      },
    });

    // Not a failed run: nothing read, nothing kept.
    for (const [event, body] of [["push", { ref: "refs/heads/main" }], ["workflow_run", workflowRun("success")]] as const) {
      const run = await call(event, body);
      expect(run.steps.filter((s) => ["jobs", "keep"].includes(s.stepKey) && s.status === "DONE")).toHaveLength(0);
    }

    // A failed run: its failed job and annotation read, the cause said, kept and told.
    const failed = await call("workflow_run", workflowRun("failure"));
    const kept = failed.steps.find((s) => s.stepKey === "keep")!.input as { items: Record<string, unknown>[] };
    expect(kept.items).toEqual([
      expect.objectContaining({
        id: "77",
        title: "acme/shop · CI on main",
        jobs: "test: Run the tests",
        annotations: "test · src/cart.test.ts:42: Expected 3 items, received 2",
        cause: expect.stringMatching(/.+/),
      }),
    ]);
    const told = failed.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
    expect(told).toEqual([expect.stringMatching(/^✖ acme\/shop · CI on main failed\n.+\nhttps:\/\/code\.example\/acme\/shop\/actions\/runs\/77$/)]);

    // Its issue, from its page, once acted on.
    await page.goto(`/a/${appId}/failure`);
    await page.getByRole("link", { name: "acme/shop · CI on main", exact: true }).click();
    await page.getByRole("button", { name: "Open an issue" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Open an issue" }).click();
    await openGate(page, "Failure issue", "issue");
    await expect(page.getByTestId("payload")).toContainText("https://api.github.com/repos/acme/shop/issues");
    await page.getByTestId("act").click();
    await page.getByTestId("act-confirm").click();
    await expect(page.getByTestId("decision")).toContainText("Approved");
    await page.goto(`/a/${appId}/failure`);
    await expect(page.getByTestId("entity-row").getByRole("cell", { name: "Issue opened", exact: true })).toHaveCount(1, { timeout: 20_000 });
  } finally {
    await page.request.patch(`/api/pipelines/${hook}`, { data: { enabled: false } });
  }
});
