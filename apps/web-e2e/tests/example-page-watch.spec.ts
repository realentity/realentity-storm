import { expect, test } from "@playwright/test";
import { installExample, waitForRun } from "./support";

// M83-T3: Page watch through the UI: installed from the gallery, three Pages added (the stand-in, src/test-steps.ts,
// gives each its text in turn): a shop with a condition, a job list, a daily page. The first check: a first reading
// each, nothing told. The second: the hourly ones read again, the daily one not yet; the shop's price under 300, told;
// the job list's small change kept, not told; each page's timeline on its page.
test("Page watch: first readings kept; a condition come true told, a small change kept quiet, a daily page not read again", async ({ page }) => {
  test.setTimeout(120_000);
  const appId = await installExample(page, "page-watch");

  const add = async (values: [string, string][], every: string) => {
    await page.goto(`/a/${appId}/web_page`);
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    for (const [label, value] of values) await form.getByLabel(label, { exact: true }).fill(value);
    await form.getByLabel("How often", { exact: true }).selectOption(every);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: values.find(([label]) => label === "Name")![1] })).toBeVisible();
  };
  await add(
    [
      ["Url", "https://watch.example/shop"],
      ["Name", "Shop"],
      ["What to watch", "The jacket's price and whether it's in stock"],
      ["Tell me when", "the price is under 300"],
    ],
    "hourly",
  );
  await add(
    [
      ["Url", "https://watch.example/jobs"],
      ["Name", "Jobs"],
      ["What to watch", "The list of open positions"],
    ],
    "hourly",
  );
  await add(
    [
      ["Url", "https://watch.example/daily"],
      ["Name", "Daily"],
      ["What to watch", "Whether the office is open"],
    ],
    "daily",
  );

  const checkNow = async () => {
    await page.goto(`/a/${appId}/web_page`);
    await page.getByRole("button", { name: "Check now" }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    return waitForRun(page, page.url().split("/").pop()!, "DONE");
  };
  const toldIn = (run: Awaited<ReturnType<typeof checkNow>>) =>
    run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);

  // The first check: a first reading of each, nothing told.
  const first = await checkNow();
  expect(toldIn(first)).toEqual([]);
  expect(first.steps.filter((s) => s.stepKey === "read" && s.status === "DONE")).toHaveLength(3);
  await page.goto(`/a/${appId}/snapshot`);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(3);
  await expect(rows.getByRole("link", { name: "First reading" })).toHaveCount(3);

  // The second: the two hourly pages read again, the daily one not; the shop's condition come true, told.
  const second = await checkNow();
  expect(second.steps.filter((s) => s.stepKey === "read" && s.status === "DONE")).toHaveLength(2);
  const told = toldIn(second);
  expect(told).toHaveLength(1);
  expect(told[0]).toMatch(/^Your pages:\n✔ Shop: .+\n {2}https:\/\/watch\.example\/shop$/);
  await page.goto(`/a/${appId}/snapshot`);
  await expect(rows).toHaveCount(5);
  const saved = second.steps.find((s) => s.stepKey === "keepSnapshots")!.input as { items: Record<string, unknown>[] };
  expect(saved.items.map((i) => [i.page, i.met, i.told, i.score])).toEqual([
    ["https://watch.example/jobs", false, false, 30],
    ["https://watch.example/shop", true, true, 50],
  ]);

  // The shop's own page: its timeline, the first reading and the change.
  await page.goto(`/a/${appId}/web_page`);
  await page.getByRole("link", { name: "Shop", exact: true }).click();
  await expect(page.getByTestId("related-row")).toHaveCount(2);
});
