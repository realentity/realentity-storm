import { expect, test } from "@playwright/test";
import { type AppDetailView, type AppEntityView } from "@realentity/storm-shared";
import { unique } from "./support";

// M72-T7e: a field's values deleted on a paused App's page, after looking at what goes; said in its history
test("a paused App's field values are deleted from its page after a look at what goes, and said in its history", async ({ page }) => {
  const name = unique("Notes");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  note:
    mine: true
    key: title
    fields:
      title: { type: text, required: true }
      tag: { type: text }
pages:
  - list: note
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as AppDetailView;
  for (const title of ["Shopping", "Taxes"]) {
    expect((await page.request.post(`/api/apps/${appId}/pages/note`, { data: { values: { title, tag: "home" } } })).status()).toBe(201);
  }

  await page.goto(`/apps/${appId}`);
  await expect(page.getByTestId("data-actions-paused-first")).toBeVisible();
  expect((await page.request.put(`/api/apps/${appId}/paused`, { data: { paused: true } })).status()).toBe(200);
  await page.reload();

  await page.getByTestId("data-field").selectOption("tag");
  await page.getByTestId("data-look").click();
  await expect(page.getByTestId("data-preview")).toContainText("note.tag: 2 values in 2 items, and 0 files, are deleted");
  await expect(page.getByTestId("data-preview")).toContainText("Only a database backup brings them back");
  await page.getByTestId("data-confirm").click();
  await expect(page.getByTestId("data-history")).toContainText("Delete a field's values: note.tag");
  await expect(page.getByTestId("data-preview")).toHaveCount(0);

  const note = (await (await page.request.get(`/api/apps/${appId}/pages/note/Shopping`)).json()) as AppEntityView;
  expect(note.row.value).toEqual({ title: "Shopping" });
});

// M72-T7e: a field copied to another on a paused App's page, after a look at what it copies and skips
test("a paused App's field is copied to another from its page, skipping an item whose target has a value", async ({ page }) => {
  const name = unique("Places");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  place:
    mine: true
    key: title
    fields:
      title: { type: text, required: true }
      city: { type: text }
      town: { type: text }
pages:
  - list: place
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as AppDetailView;
  for (const [title, town] of [["Home", null], ["Office", "Lom"]]) {
    expect((await page.request.post(`/api/apps/${appId}/pages/place`, { data: { values: { title, city: "Sofia", town } } })).status()).toBe(201);
  }
  expect((await page.request.put(`/api/apps/${appId}/paused`, { data: { paused: true } })).status()).toBe(200);

  await page.goto(`/apps/${appId}`);
  await page.getByTestId("data-kind").selectOption("copyField");
  await page.getByTestId("data-field").selectOption("city");
  await page.getByTestId("data-copy-to").selectOption("town");
  await page.getByTestId("data-look").click();
  await expect(page.getByTestId("data-preview")).toContainText("place.city → town: 1 value in 1 item, and 0 files, are copied; 1 skipped");
  await expect(page.getByTestId("data-skipped")).toContainText("Office: town has a value already");
  await page.getByTestId("data-confirm").click();
  await expect(page.getByTestId("data-history")).toContainText("Copy a field to another: place.city → town");

  const home = (await (await page.request.get(`/api/apps/${appId}/pages/place/Home`)).json()) as AppEntityView;
  expect(home.row.value).toMatchObject({ city: "Sofia", town: "Sofia" });
});
