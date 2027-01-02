import { expect, test } from "@playwright/test";
import { testDay } from "@realentity/storm-testing";
import { enablePipeline, installExample, pipelineIdOf, runNow, sendToBot, toldBy, waitForRun, withTelegramBot, workerSeesBot } from "./support";

// M85-T4: Journal through the UI (Telegram is a stand-in, src/test-telegram.ts; the model too, src/test-llm.ts: a mood
// and a topic each the first of its labels the entry names). An entry of this day a year ago added on its list; /journal
// with a #tag, one with a photo as its caption, one with nothing. Your week: the two of this week; Your month: nothing
// last month, nothing told; On this day: the one a year ago.
test("Journal: /journal entries with their mood and tags, a photo too; the week summed up; on this day a year ago", async ({ page }) => {
  test.setTimeout(150_000);
  const appId = await installExample(page, "journal");
  const [fromTelegram, week, month, onThisDay] = await Promise.all(
    ["From Telegram", "Your week", "Your month", "On this day"].map((name) => pipelineIdOf(page, appId, name)),
  );
  const today = testDay(0);
  await page.goto(`/a/${appId}/entry`);
  await page.getByTestId("add-entity").click();
  const add = page.getByTestId("add-form");
  await add.getByLabel("Title", { exact: true }).fill("The first day");
  await add.getByLabel("Text", { exact: true }).fill("We moved into the new flat.");
  await add.getByLabel("Day", { exact: true }).fill(`${Number(today.slice(0, 4)) - 1}${today.slice(4)}`);
  await add.getByLabel("Mood", { exact: true }).selectOption("great");
  await add.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "The first day" })).toBeVisible();

  await withTelegramBot(page, async () => {
    await enablePipeline(page, fromTelegram);
    try {
      await workerSeesBot(page);
      await sendToBot(page, "/journal A good walk in the park with the family #weekend");
      expect(await toldBy(page, fromTelegram, 1)).toBe("Kept: A good walk in the park with the family (good; weekend, family)");
      await sendToBot(page, "/journal Tired after work, a low day", { photo: "memo-photo" });
      expect(await toldBy(page, fromTelegram, 2)).toBe("Kept: Tired after work, a low day (low; work)");
      await sendToBot(page, "/journal");
      expect(await toldBy(page, fromTelegram, 3)).toBe("Nothing kept: write something after /journal, or send a photo with /journal as its caption.");
    } finally {
      await page.request.patch(`/api/pipelines/${fromTelegram}`, { data: { enabled: false } });
    }

    const told = async (pipelineId: string) => {
      const run = await waitForRun(page, await runNow(page, pipelineId), "DONE");
      return run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
    };
    // The summary (the stand-in's: their titles), the two of one day in no set order.
    const [weekly] = await told(week);
    const [head, ...lines] = weekly.split("\n");
    expect(head).toBe("📔 Your week: 2 entries (good 1, low 1)");
    expect(lines.sort()).toEqual(["A good walk in the park with the family", "Tired after work, a low day"]);
    expect(await told(month)).toEqual([]);
    expect(await told(onThisDay)).toEqual(["📖 A year ago today: The first day\nWe moved into the new flat."]);
  });

  await page.goto(`/a/${appId}/entry`);
  const cards = page.getByTestId("entity-row");
  await expect(cards).toHaveCount(3);
  await expect(cards.filter({ hasText: "Tired after work" }).getByRole("img")).toHaveCount(1);
  await page.getByTestId("filter-tags").locator('[data-value="weekend"]').click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("A good walk in the park");
});
