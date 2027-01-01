import { expect, test } from "@playwright/test";
import { installExample, pipelineIdOf, runNow, waitForRun } from "./support";

// M83-T2: Mentions through the UI: installed from the gallery, a Term added (Acme Storm, not with "weather", its
// Mastodon tag); Look now: each source's stand-in (src/test-steps.ts) gives its mentions, the one with "weather" and the
// one too old left out, the namesake kept as ignored, each other's tone and weight from what it says; the complaint and
// the important one told at once. Looked again: nothing new, nothing told. The evening's digest: the day's mentions by
// weight, the Term's count kept for its chart.
test("Mentions: found across the sources, a namesake set aside, the negative and the important told at once; the evening's digest", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const appId = await installExample(page, "mentions");
  const today = await pipelineIdOf(page, appId, "Mentions today");

  await page.goto(`/a/${appId}/term`);
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  await form.getByLabel("Name", { exact: true }).fill("Acme Storm");
  await form.getByLabel("About", { exact: true }).fill("The open-source workflow tool");
  await form.getByLabel("Not with", { exact: true }).fill("weather");
  await form.getByLabel("Mastodon tag", { exact: true }).fill("acmestorm");
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Acme Storm" })).toBeVisible();

  const lookNow = async () => {
    await page.goto(`/a/${appId}/mention`);
    await page.getByRole("button", { name: "Look now" }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    return waitForRun(page, page.url().split("/").pop()!, "DONE");
  };
  const first = await lookNow();
  const told = first.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
  expect(told).toHaveLength(1);
  expect(told[0]).toMatch(/^Mentions to look at now:\n/);
  expect(told[0]).toContain("★ Acme Storm: Acme Storm 2.0 released (news)\n  https://press.example/acme-storm-2");
  expect(told[0]).toContain("⚠ Acme Storm: Acme Storm keeps crashing (reddit)");
  expect(told[0]).not.toContain("Support for Acme Storm");

  // Five about the Term and the namesake, as ignored; the one with "weather" and the old one never kept.
  const itemsOf = (key: string) =>
    first.steps.filter((st) => st.stepKey === key && st.status === "DONE").flatMap((st) => (st.input as { items: Record<string, unknown>[] }).items);
  const saved = [...itemsOf("keep").map((data) => ({ data, stage: "new" })), ...itemsOf("setAside").map((data) => ({ data, stage: "ignored" }))];
  const byTitle = Object.fromEntries(saved.map((e) => [String(e.data.title), e]));
  expect(Object.keys(byTitle).sort()).toEqual([
    "Acme Storm 2.0 released",
    "Acme Storm Bar & Grill opens",
    "Acme Storm keeps crashing",
    "Comment on: Show HN: my tools",
    "Support for Acme Storm",
  ]);
  expect(byTitle["Acme Storm Bar & Grill opens"]).toMatchObject({ stage: "ignored", data: { namesake: true, source: "mastodon" } });
  expect(byTitle["Acme Storm keeps crashing"].data).toMatchObject({ tone: "negative", score: 40, source: "reddit", term: "Acme Storm" });
  expect(byTitle["Comment on: Show HN: my tools"].data).toMatchObject({
    url: "https://news.ycombinator.com/item?id=42",
    source: "hacker_news",
    tone: "neutral",
    author: "dev1",
  });
  expect(byTitle["Support for Acme Storm"].data).toMatchObject({ source: "github", author: "octo", score: 20 });

  // On the list: grouped by the Term, as cards.
  await page.goto(`/a/${appId}/mention`);
  await expect(page.getByText("Acme Storm 2.0 released")).toBeVisible();

  // Looked again: nothing new, nothing checked or told.
  const again = await lookNow();
  expect(again.steps.filter((s) => ["about", "tell"].includes(s.stepKey) && s.status === "DONE")).toHaveLength(0);

  // The evening: the day's four by weight (the namesake left out), the Term's count kept.
  const evening = await waitForRun(page, await runNow(page, today), "DONE");
  const digest = evening.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
  expect(digest).toHaveLength(1);
  const lines = digest[0].split("\n").filter((l) => l.startsWith("• "));
  expect(lines).toEqual([
    "• Acme Storm: Acme Storm 2.0 released (news, neutral)",
    "• Acme Storm: Acme Storm keeps crashing (reddit, negative)",
    "• Acme Storm: Comment on: Show HN: my tools (hacker_news, neutral)",
    "• Acme Storm: Support for Acme Storm (github, neutral)",
  ]);
  const trend = evening.steps.find((s) => s.stepKey === "trend")!.output as { items: { term: string; mentions: number }[] };
  expect(trend.items).toEqual([expect.objectContaining({ term: "Acme Storm", mentions: 4 })]);
});
