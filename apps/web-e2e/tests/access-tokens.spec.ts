import { type AccessTokenView, type AppDetailView } from "@realentity/storm-shared";
import { expect, test } from "@playwright/test";
import { authenticatorCode, unique } from "./support";

// M81-E1: Settings → Access tokens: a token made on its page with its grants, shown once, used, revoked and deleted.
test("Settings → Access tokens: make one with grants, see it once, use it, revoke it, delete it", async ({ page }) => {
  const name = unique("Script");
  const title = unique("Token notes");
  const acronym = `tok_${Date.now().toString(36)}`;
  const app = (await (
    await page.request.post("/api/apps", {
      data: {
        source: `title: ${title}\nacronym: ${acronym}\ntypes:\n  note:\n    mine: true\n    key: text\n    fields:\n      text: { type: text, required: true }\n  label:\n    key: name\n    fields:\n      name: { type: text, required: true }\n`,
      },
    })
  ).json()) as AppDetailView;

  await page.goto("/settings/access");
  const card = page.getByTestId("access-tokens");
  await card.getByTestId("access-token-add").click();
  await expect(page).toHaveURL(/\/settings\/access\/new$/);
  const save = page.getByTestId("access-token-save");
  const why = page.getByTestId("access-token-why");
  await expect(save).toBeDisabled();
  await expect(why).toHaveText("Give it a name.");
  await page.getByTestId("access-token-name").fill(name);
  await expect(why).toHaveText("Tick at least one right, or Design Apps.");

  // The search finds the App by a type's title.
  await page.getByTestId("access-grant-search").fill("label");
  const grants = page.locator(`[data-testid="access-grant-app"][data-app="${title}"]`);
  await expect(grants).toBeVisible();
  await page.getByTestId("access-grant-search").fill("no such thing at all zz");
  await expect(grants).toBeHidden();
  await page.getByTestId("access-grant-search").fill(title);

  // All ticks each type there is; one type unticked leaves it mixed. Change my fields warns first.
  const all = grants.locator('[data-testid="access-grant-row"][data-type="all"]');
  const note = grants.locator('[data-testid="access-grant-row"][data-type="Note"]');
  const label = grants.locator('[data-testid="access-grant-row"][data-type="Label"]');
  await all.getByTestId("access-grant-read").check();
  await expect(note.getByTestId("access-grant-read")).toBeChecked();
  await expect(label.getByTestId("access-grant-read")).toBeChecked();
  await note.getByTestId("access-grant-changeMine").check();
  await expect(note.getByTestId("access-grant-write")).toBeChecked();
  await expect(page.getByTestId("access-token-mine-warning")).toBeVisible();
  await note.getByTestId("access-grant-write").uncheck();
  await expect(note.getByTestId("access-grant-changeMine")).not.toBeChecked();
  await expect(page.getByTestId("access-token-mine-warning")).toBeHidden();
  await label.getByTestId("access-grant-read").uncheck();
  await expect(all.getByTestId("access-grant-read")).not.toBeChecked();
  await expect(note.getByTestId("access-grant-read")).toBeChecked();
  await grants.getByTestId("access-grant-run").check();
  await expect(page.getByTestId("access-token-summary")).toHaveText(`${title}: Note: read · run its pipelines`);

  await expect(why).toHaveText("Enter the 6-digit code from your authenticator app.");
  await expect(save).toBeDisabled();
  await page.getByTestId("access-token-code").fill(await authenticatorCode());
  await expect(why).toBeHidden();
  await save.click();

  // Shown once, then back to the list.
  const value = await page.getByTestId("access-token-value").inputValue();
  expect(value).toMatch(/^storm_[A-Za-z0-9_-]{43}$/);
  await page.getByTestId("access-token-done").click();
  await expect(page).toHaveURL(/\/settings\/access$/);

  const row = card.getByTestId("access-token").filter({ hasText: name });
  await expect(row.getByTestId("access-token-status")).toHaveText("active");
  await expect(row.getByTestId("access-token-grant")).toContainText("Note: read");
  await expect(row.getByTestId("access-token-grant")).toContainText("run its pipelines");
  await expect(row.getByTestId("access-token-grant")).not.toContainText("Label");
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

// M82-E1: a token with Design only: no grant, made and listed with what it does
test("Settings → Access tokens: a token with Design only", async ({ page }) => {
  const name = unique("Designer");
  await page.goto("/settings/access/new");
  await page.getByTestId("access-token-name").fill(name);
  await expect(page.getByTestId("access-token-why")).toHaveText("Tick at least one right, or Design Apps.");
  await page.getByTestId("access-token-design").check();
  await expect(page.getByTestId("access-token-summary")).toContainText("Design Apps");
  await page.getByTestId("access-token-code").fill(await authenticatorCode());
  await page.getByTestId("access-token-save").click();
  const value = await page.getByTestId("access-token-value").inputValue();
  await page.getByTestId("access-token-done").click();

  const row = page.getByTestId("access-token").filter({ hasText: name });
  await expect(row.getByTestId("access-token-design-line")).toContainText("Design Apps");
  await expect(row).not.toContainText("No grants");
  const self = await page.request.get("/api/v1/token", { headers: { Authorization: `Bearer ${value}` } });
  expect(((await self.json()) as { design: boolean }).design).toBe(true);
  const made = ((await (await page.request.get("/api/access-tokens")).json()) as AccessTokenView[]).find((t) => t.name === name)!;
  await page.request.delete(`/api/access-tokens/${made.accessTokenId}`);
});
