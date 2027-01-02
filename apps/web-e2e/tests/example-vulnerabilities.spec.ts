import { expect, test } from "@playwright/test";
import { addCredentialForNeed, installExample, openGate, pipelineIdOf, waitForRun } from "./support";

// M84-T4: Vulnerabilities through the UI: installed from the gallery, two Dependencies added (GitHub's advisory
// database is a stand-in, src/test-steps.ts: two advisories for acme-parser@1.2.0, none for the other); Check now: both
// kept and weighed, the one that reaches its use told; again: nothing new. Then an issue for it, from its page, sent to
// the dependency's repository once acted on: the advisory marked with its issue.
test("Vulnerabilities: advisories for the version run, the one that matters told; an issue opened once approved", async ({ page }) => {
  test.setTimeout(120_000);
  const appId = await installExample(page, "vulnerabilities");
  const issue = await pipelineIdOf(page, appId, "Advisory issue");
  await page.goto(`/pipelines/${issue}`);
  await addCredentialForNeed(page, "github", "github_pat_made-up-e2e");

  const add = async (values: [string, string][], ecosystem: string) => {
    await page.goto(`/a/${appId}/dependency`);
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    for (const [label, value] of values) await form.getByLabel(label, { exact: true }).fill(value);
    await form.getByLabel("Ecosystem", { exact: true }).selectOption(ecosystem);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: values[0][1] })).toBeVisible();
  };
  await add(
    [
      ["Package", "acme-parser"],
      ["Version", "1.2.0"],
      ["How you use it", "Its templates render pages from what users upload"],
      ["Repository", "acme/shop"],
    ],
    "npm",
  );
  await add([["Package", "tiny-util"]], "npm");

  const checkNow = async () => {
    await page.goto(`/a/${appId}/advisory`);
    await page.getByRole("button", { name: "Check now" }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    return waitForRun(page, page.url().split("/").pop()!, "DONE");
  };
  const first = await checkNow();
  const saved = first.steps.find((s) => s.stepKey === "keep")!.input as { items: Record<string, unknown>[] };
  expect(saved.items.map((a) => [a.ghsa, a.dependency, a.severity, a.patched, a.score])).toEqual([
    ["GHSA-e2e1-0001", "acme-parser", "high", "1.3.0", 85],
    ["GHSA-e2e1-0002", "acme-parser", "medium", "1.2.5", 30],
  ]);
  const told = first.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
  expect(told).toEqual([
    "Advisories for what you run:\n• acme-parser: Code injection in acme-parser's templates. score 85 (high, 85), fixed in 1.3.0\n  https://advisories.example/GHSA-e2e1-0001",
  ]);
  const again = await checkNow();
  expect(again.steps.filter((s) => ["weigh", "tell"].includes(s.stepKey) && s.status === "DONE")).toHaveLength(0);

  // Its issue, from its page: sent to acme/shop once acted on; the advisory marked.
  await page.goto(`/a/${appId}/advisory`);
  await page.getByRole("link", { name: /^Code injection/ }).click();
  await page.getByRole("button", { name: "Open an issue" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Open an issue" }).click();
  await openGate(page, "Advisory issue", "issue");
  await expect(page.getByTestId("payload")).toContainText("https://api.github.com/repos/acme/shop/issues");
  await expect(page.getByTestId("payload")).toContainText("Security: Code injection");
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved");
  await page.goto(`/a/${appId}/advisory`);
  await expect(page.getByTestId("entity-row").filter({ hasText: "Code injection" }).getByRole("cell", { name: "Issue opened", exact: true })).toHaveCount(1, {
    timeout: 20_000,
  });
});
