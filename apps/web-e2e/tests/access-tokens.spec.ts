import { type AccessTokenView, type AppDetailView } from "@realentity/storm-shared";
import { expect, test } from "@playwright/test";
import { authenticatorCode, unique } from "./support";

// M81-E1: Settings → Access tokens: a token made with its grants, shown once, used, revoked and deleted.
test("Settings → Access tokens: make one with grants, see it once, use it, revoke it, delete it", async ({ page }) => {
  const name = unique("Script");
  const title = unique("Token notes");
  const acronym = `tok_${Date.now().toString(36)}`;
  const app = (await (
    await page.request.post("/api/apps", {
      data: { source: `title: ${title}\nacronym: ${acronym}\ntypes:\n  note:\n    mine: true\n    key: text\n    fields:\n      text: { type: text, required: true }\n` },
    })
  ).json()) as AppDetailView;

  await page.goto("/settings/access");
  const card = page.getByTestId("access-tokens");
  await card.getByTestId("access-token-add").click();
  await page.getByTestId("access-token-name").fill(name);

  // Read on all the App's types, and run; change my fields warns first.
  const grants = page.locator(`[data-testid="access-grant-app"][data-app="${title}"]`);
  const all = grants.locator('[data-testid="access-grant-row"][data-type="all"]');
  await all.getByTestId("access-grant-read").check();
  await all.getByTestId("access-grant-changeMine").check();
  await expect(all.getByTestId("access-grant-write")).toBeChecked();
  await expect(page.getByTestId("access-token-mine-warning")).toBeVisible();
  await all.getByTestId("access-grant-write").uncheck();
  await expect(all.getByTestId("access-grant-changeMine")).not.toBeChecked();
  await expect(page.getByTestId("access-token-mine-warning")).toBeHidden();
  await grants.getByTestId("access-grant-run").check();

  await expect(page.getByTestId("access-token-save")).toBeDisabled();
  await page.getByTestId("access-token-code").fill(await authenticatorCode());
  await page.getByTestId("access-token-save").click();

  // Shown once.
  const value = await page.getByTestId("access-token-value").inputValue();
  expect(value).toMatch(/^storm_[A-Za-z0-9_-]{43}$/);
  await page.getByTestId("access-token-done").click();
  await expect(page.getByTestId("access-token-value")).toBeHidden();

  const row = card.getByTestId("access-token").filter({ hasText: name });
  await expect(row.getByTestId("access-token-status")).toHaveText("active");
  await expect(row.getByTestId("access-token-grant")).toHaveText(`${title}: all types: read · run its pipelines`);
  await expect(card).not.toContainText(value);

  // A program uses it: it sees the App, and only that.
  const used = await page.request.get("/api/v1/apps", { headers: { Authorization: `Bearer ${value}` } });
  expect(used.status()).toBe(200);
  expect(((await used.json()) as { appId: string }[]).map((a) => a.appId)).toEqual([app.appId]);

  // Its log shows the call.
  await page.reload();
  await row.getByTestId("access-token-log").click();
  await expect(page.getByTestId("access-token-log-table")).toContainText("/api/v1/apps");
  await page.keyboard.press("Escape");

  // Revoked: asked first, refused from then on.
  await row.getByTestId("access-token-revoke").click();
  await page.getByTestId("access-token-revoke-confirm").click();
  await expect(row.getByTestId("access-token-status")).toHaveText("revoked");
  expect((await page.request.get("/api/v1/apps", { headers: { Authorization: `Bearer ${value}` } })).status()).toBe(401);

  // Deleted: asked first.
  await row.getByTestId("access-token-delete").click();
  await page.getByTestId("access-token-delete-confirm").click();
  await expect(row).toHaveCount(0);
  const left = (await (await page.request.get("/api/access-tokens")).json()) as AccessTokenView[];
  expect(left.some((t) => t.name === name)).toBe(false);
  await page.request.delete(`/api/apps/${app.appId}`);
});
