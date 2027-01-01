import { expect, test } from "@playwright/test";
import { installExample, pipelineIdOf, runNow, waitForRun } from "./support";

// M83-T1: Feeds through the UI: installed from the gallery, what I care about set on its pipeline's page, a Feed added
// (news.example: twelve articles of the last hours, scored by the scripted model from their text, and one too old) and
// one mistyped; Read my feeds now: the 10 best to read, the other 2 skipped, the old one not read, the mistyped feed
// failing alone; the best sent in one message; read again, nothing scored twice. Starred this week: what I starred.
test("Feeds: the day's best kept to read and sent, the rest skipped, none scored twice; what I starred told on Sunday", async ({ page }) => {
  test.setTimeout(120_000);
  const appId = await installExample(page, "feeds");
  const read = await pipelineIdOf(page, appId, "Read my feeds");
  const starred = await pipelineIdOf(page, appId, "Starred this week");

  await page.goto(`/pipelines/${read}`);
  const needs = page.getByTestId("needs-card");
  await needs.getByTestId("need-text-interests").fill("Self-hosting and databases");
  await needs.getByRole("button", { name: /^Save What you care about/ }).click();
  await expect(needs.getByTestId("needs-missing")).toHaveCount(0);

  for (const [url, name] of [
    ["https://news.example/feed.xml", "News"],
    ["https://news.example/typo.xml", "Mistyped"],
  ]) {
    await page.goto(`/a/${appId}/feed`);
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    await form.getByLabel("Url", { exact: true }).fill(url);
    await form.getByLabel("Name", { exact: true }).fill(name);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
  }

  const readNow = async () => {
    await page.goto(`/a/${appId}/article`);
    await page.getByRole("button", { name: "Read my feeds now" }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    return waitForRun(page, page.url().split("/").pop()!, "DONE");
  };
  const first = await readNow();
  // The mistyped feed failed alone; the rest went on.
  expect(first.summary).toMatch(/1 item failed/);
  const told = first.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
  expect(told).toHaveLength(1);
  expect(told[0]).toMatch(/^This morning's best from your feeds:\n• Article 1 \(95\)\n {2}https:\/\/news\.example\/articles\/1\n/);
  expect(told[0]).toContain("Article 10 (50)");
  expect(told[0]).not.toContain("Article 11");

  await page.goto(`/a/${appId}/article`);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(12);
  await expect(rows.first()).toContainText("Article 1");
  await expect(rows.first()).toContainText("News");
  await expect(rows.getByRole("cell", { name: "To read", exact: true })).toHaveCount(10);
  await expect(rows.filter({ hasText: "Article 12" }).getByRole("cell", { name: "Skipped", exact: true })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Article 13" })).toHaveCount(0);

  // Read again: the same articles, kept already: none scored, nothing told.
  const again = await readNow();
  expect(again.steps.filter((s) => s.stepKey === "score" && s.status === "DONE")).toHaveLength(0);
  expect(again.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE")).toHaveLength(0);

  // One starred on its page; Sunday's digest names it.
  await page.goto(`/a/${appId}/article`);
  await rows.getByRole("link", { name: "Article 2", exact: true }).click();
  const form = page.getByTestId("entity-form");
  await form.getByLabel("Starred", { exact: true }).selectOption("true");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByLabel("Starred", { exact: true })).toHaveValue("true");
  const digest = await waitForRun(page, await runNow(page, starred), "DONE");
  const sent = digest.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatch(/^What you starred this week:\n\n[\s\S]*Article 2/);
});
