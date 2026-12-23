import { expect, test } from "@playwright/test";
import { enablePipeline, installExample, pipelineIdOf, runOf, sendToBot, withTelegramBot, workerSeesBot } from "./support";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

// M73-T6: Memos through the UI: installed from the gallery, a memo added on its list with a photo and tags, its title
// changed on its form; /memo on the Storm bot with a photo as its caption and as a text (Telegram is a stand-in,
// src/test-telegram.ts, its photo downloaded by file.keep); the list searched, filtered by a tag and by the day.
test("Memos: added on the list with a photo, renamed; /memo on the bot with a photo and as text; searched, filtered by tag and day", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const appId = await installExample(page, "memos");
  const fromTelegram = await pipelineIdOf(page, appId, "From Telegram");
  const rows = page.getByTestId("entity-row");

  // Added with a photo and two tags, then renamed: its key is Storm's, so the memo stays one.
  await page.goto(`/a/${appId}/memo`);
  await page.getByTestId("add-entity").click();
  const add = page.getByTestId("add-form");
  await add.getByLabel("Title", { exact: true }).fill("Wi-Fi at the cottage");
  await add.getByLabel("Text", { exact: true }).fill("Network Cottage, the password on the router's back.");
  await add.getByLabel("Photo", { exact: true }).setInputFiles({ name: "router.png", mimeType: "image/png", buffer: PNG });
  await expect(add.getByTestId("file-photo").getByRole("link", { name: "router.png" })).toBeVisible();
  await add.getByLabel("Tags", { exact: true }).fill("cottage,wifi");
  await add.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Wi-Fi at the cottage" })).toBeVisible();
  const memo = page.url();
  const form = page.getByTestId("entity-form");
  await form.getByLabel("Title", { exact: true }).fill("Cottage Wi-Fi");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "Cottage Wi-Fi" })).toBeVisible();
  expect(page.url()).toBe(memo);

  // /memo on the bot: a photo with it as its caption, its #words the tags; then one as a text.
  await withTelegramBot(page, async () => {
    await enablePipeline(page, fromTelegram);
    try {
      const runs = async () =>
        ((await (await page.request.get(`/api/runs?pipelineId=${fromTelegram}`)).json()) as { runId: string }[]).map((r) => r.runId);
      // Each message's run, done: the newest one's.
      const done = async (count: number) => {
        await expect.poll(async () => (await runs()).length, { timeout: 20_000 }).toBe(count);
        const statuses = async () => Promise.all((await runs()).map(async (id) => (await runOf(page, id)).status));
        await expect.poll(statuses, { timeout: 30_000 }).toEqual(Array<string>(count).fill("DONE"));
        const all = await Promise.all((await runs()).map((id) => runOf(page, id)));
        return all.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
      };
      await workerSeesBot(page);
      await sendToBot(page, "/memo Parking: level 3, spot 42 #car", { photo: "memo-photo" });
      const photo = await done(1);
      expect(photo.steps.find((s) => s.stepKey === "kept")!.input).toEqual({ text: "Kept: Parking: level 3, spot 42" });
      await sendToBot(page, "/memo Call the plumber about the #cottage tap");
      await done(2);
    } finally {
      await page.request.patch(`/api/pipelines/${fromTelegram}`, { data: { enabled: false } });
    }
  });
  await page.goto(`/a/${appId}/memo`);
  await expect(rows).toHaveCount(3);
  const parking = rows.filter({ hasText: "Parking: level 3, spot 42" });
  await expect(parking.getByTestId("value-chips")).toHaveText("car");
  await expect(parking.getByRole("img")).toHaveCount(1);
  await parking.getByRole("link", { name: "Parking: level 3, spot 42" }).click();
  await expect(page.getByTestId("entity-fields").getByRole("img")).toHaveCount(1);

  // Searched; by a tag; by the day they were kept on.
  await page.goto(`/a/${appId}/memo`);
  await page.getByRole("textbox", { name: "Search" }).fill("plumber");
  await page.getByRole("textbox", { name: "Search" }).press("Enter");
  await expect(rows).toHaveText([/Call the plumber about the tap/]);
  await page.goto(`/a/${appId}/memo`);
  const tags = page.getByTestId("filter-tags");
  await expect(tags.locator('[data-value="cottage"]')).toContainText("2");
  await tags.locator('[data-value="cottage"]').click();
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "Parking" })).toHaveCount(0);
  await page.goto(`/a/${appId}/memo`);
  const today = new Date().toLocaleDateString("sv");
  await page.getByTestId("filter-@firstSeen").locator(`[data-day="${today}"]`).click();
  await expect(rows).toHaveCount(3);
});
