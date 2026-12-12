import { expect, test } from "@playwright/test";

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
