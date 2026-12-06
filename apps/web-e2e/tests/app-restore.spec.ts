import { expect, test } from "@playwright/test";
import type { AppDetailView, PipelineDetailView } from "@realentity/storm-shared";
import { acronymOf, createPipeline, unique } from "./support";

// M72-T7: an App and its pipeline restored to an earlier save: what it would change is shown first, then it is a draft,
// saved with Save all.
test("an earlier save of an App is looked at, opened as a draft and saved with its pipeline", async ({ page }) => {
  const name = unique("Restored books");
  const feed = `${name} · Feed`;
  const source = (fields: string) => `title: ${name}
types:
  Book:
    key: title
    fields:
      title: { type: text, required: true }
${fields}`;
  const pipelineSource = (pipeline: string, text: string) =>
    `title: ${pipeline}\napp: ${acronymOf(name)}\nsteps:\n  - id: tell\n    type: notify.telegram\n    with: { text: "${text}" }\n`;
  const created = await page.request.post("/api/apps", { data: { source: source("") } });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as AppDetailView;
  const { pipelineId } = await createPipeline(page, pipelineSource(feed, "First"));
  const gone = await createPipeline(page, pipelineSource(`${name} · Gone`, "First"));
  expect((await page.request.post(`/api/pipelines/${pipelineId}/versions`, { data: { source: pipelineSource(feed, "Second") } })).status()).toBe(201);
  expect((await page.request.put(`/api/apps/${appId}`, { data: { source: source("      year: { type: number }\n") } })).status()).toBe(200);
  expect((await page.request.delete(`/api/pipelines/${gone.pipelineId}`)).status()).toBe(204);

  await page.goto(`/apps/${appId}`);
  await page.getByTestId("restore-app").click();
  await expect(page).toHaveURL(new RegExp(`/apps/${appId}/restore$`));
  const points = page.getByTestId("restore-point");
  await expect(points).toHaveCount(5);
  await expect(points.nth(0)).toContainText("Book.year added");
  await expect(points.nth(1)).toContainText(`${feed} v2`);

  // As it is now: nothing to restore.
  await points.nth(0).click();
  await expect(page.getByTestId("restore-nothing")).toBeVisible();
  await expect(page.getByTestId("restore-open")).toBeDisabled();
  await page.goBack();

  await points.nth(2).click();
  await expect(page.getByTestId("restore-changes")).toContainText("Book.year removed");
  await expect(page.getByTestId("restore-pipeline")).toHaveCount(1);
  await expect(page.getByTestId("restore-pipeline")).toContainText(feed);
  await expect(page.getByTestId("restore-left")).toContainText(`${name} · Gone: deleted, so it can't be restored`);
  await expect(page.getByTestId("restore-notes")).toContainText("Deleted data doesn't come back.");
  const preview = page.url();
  await page.getByTestId("restore-open").click();
  await page.waitForURL(new RegExp(`/apps/${appId}/edit\\?draft=[0-9a-f-]{36}$`));
  const designer = page.url();
  const restored = page.getByTestId("draft-restored");
  await expect(restored).toContainText("Data deleted since doesn't come back.");
  await expect(restored).toContainText(`Deleted, so not restored: ${name} · Gone.`);
  await expect(page.getByTestId("draft-note")).toContainText(`Save all saves its pipelines too: ${feed}`);

  // One draft an App: another can't be opened over it.
  await page.goto(preview);
  await expect(page.getByTestId("restore-open-draft")).toBeVisible();
  await expect(page.getByTestId("restore-open")).toBeDisabled();

  // A change of the draft keeps what is said of it.
  await page.goto(designer);
  await page.getByTestId("tab-yaml").click();
  const box = page.getByTestId("app-source");
  await box.fill(`${await box.inputValue()}      isbn: { type: text }\n`);
  await page.getByTestId("keep-in-draft").click();
  await expect(page.getByTestId("keep-in-draft")).toBeDisabled();
  await page.reload();
  await expect(restored).toContainText("Data deleted since doesn't come back.");

  await page.getByTestId("save-draft").click();
  await page.waitForURL(new RegExp(`/apps/${appId}$`));
  const app = (await (await page.request.get(`/api/apps/${appId}`)).json()) as AppDetailView;
  expect(Object.keys(app.definition.types.Book.fields)).toEqual(["title", "isbn"]);
  const saved = (await (await page.request.get(`/api/pipelines/${pipelineId}`)).json()) as PipelineDetailView;
  expect([saved.currentVersion, saved.current?.definition.steps[0].with.text]).toEqual([3, "First"]);
});

test("a version from before saves were recorded together: what is said when only the App can be restored", async ({ page }) => {
  // The test database has no such version: the server's answers for one (covered in the api's tests) are given here.
  const created = await page.request.post("/api/apps", {
    data: { source: `title: ${unique("Older books")}\ntypes:\n  Book:\n    key: title\n    fields:\n      title: { type: text, required: true }\n` },
  });
  const { appId } = (await created.json()) as AppDetailView;
  const dateCreated = "2026-01-05T10:00:00.000Z";
  await page.route(`**/api/apps/${appId}/restore?*`, (route) =>
    route.fulfill({ json: { points: [{ savePointId: null, version: 1, dateCreated, changes: ["App v1"] }], total: 1 } }),
  );
  await page.route(`**/api/apps/${appId}/restore/preview`, (route) => {
    expect(route.request().postDataJSON()).toEqual({ version: 1 });
    return route.fulfill({
      json: { savePointId: null, version: 1, dateCreated, app: ["Book.year removed"], data: [{ path: "Book.year", message: "can't be removed: 1 item has a value" }], pipelines: [], deleted: [], moved: [], newer: [], others: [], openDraftId: null },
    });
  });
  await page.goto(`/apps/${appId}/restore`);
  await expect(page.getByTestId("restore-point")).toContainText("App only");
  await page.getByTestId("restore-point").click();
  await expect(page).toHaveURL(/\/restore\/v1$/);
  await expect(page.getByTestId("restore-app-only")).toContainText("Only the App can be restored.");
  // M72-T7e
  await expect(page.getByTestId("restore-data-issues").getByRole("listitem")).toHaveText("Book.year can't be removed: 1 item has a value");
  await expect(page.getByTestId("restore-open")).toBeEnabled();
});
