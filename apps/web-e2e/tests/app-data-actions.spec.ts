import { expect, test } from "@playwright/test";
import { type AppDetailView, type AppEntityView } from "@realentity/storm-shared";
import { unique } from "./support";

// M72-T7e: a field's values deleted on a paused App's page, after looking at what goes; said in its history
test("a paused App's field values are deleted from its page after a look at what goes, and said in its history", async ({ page }) => {
  const name = unique("Notes");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `name: ${name}
types:
  Note:
    mine: true
    key: title
    fields:
      title: { type: text, required: true }
      tag: { type: text }
pages:
  - list: Note
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as AppDetailView;
  for (const title of ["Shopping", "Taxes"]) {
    expect((await page.request.post(`/api/apps/${appId}/pages/Note`, { data: { values: { title, tag: "home" } } })).status()).toBe(201);
  }

  await page.goto(`/apps/${appId}`);
  await expect(page.getByTestId("data-actions-paused-first")).toBeVisible();
  expect((await page.request.put(`/api/apps/${appId}/paused`, { data: { paused: true } })).status()).toBe(200);
  await page.reload();

  await page.getByTestId("data-field").selectOption("tag");
  await page.getByTestId("data-look").click();
  await expect(page.getByTestId("data-preview")).toContainText("Note.tag: 2 values in 2 items, and 0 files, are deleted");
  await expect(page.getByTestId("data-preview")).toContainText("Only a database backup brings them back");
  await page.getByTestId("data-confirm").click();
  await expect(page.getByTestId("data-history")).toContainText("Delete a field's values: Note.tag");
  await expect(page.getByTestId("data-preview")).toHaveCount(0);

  const note = (await (await page.request.get(`/api/apps/${appId}/pages/Note/Shopping`)).json()) as AppEntityView;
  expect(note.row.value).toEqual({ title: "Shopping" });
});
