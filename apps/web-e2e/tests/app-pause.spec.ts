import { expect, test } from "@playwright/test";
import { type AppDetailView } from "@realentity/storm-shared";
import { unique } from "./support";

// M72-T7e: an App paused from its page, after it says what that does: said on its pages, its data held; resumed
test("an App paused on its page says so on each of its pages and holds its data; resumed, it doesn't", async ({ page }) => {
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
pages:
  - list: note
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as AppDetailView;
  const add = (title: string) => page.request.post(`/api/apps/${appId}/pages/note`, { data: { values: { title } } });

  await page.goto(`/apps/${appId}`);
  await page.getByTestId("pause-app").click();
  await expect(page.getByTestId("pause-says")).toContainText("No new run of its pipelines starts");
  await expect(page.getByTestId("pause-says")).toContainText("Resuming turns no pipeline on");
  await page.getByTestId("confirm-pause").click();
  await expect(page.getByTestId("app-paused")).toContainText("no new run starts, and its data can't be changed until it is resumed");
  await expect(page.getByTestId("app-paused-runs")).toHaveText("No run of it is going.");
  await expect(page.getByTestId("resume-app")).toBeVisible();

  await page.goto(`/a/${appId}/note`);
  await expect(page.getByTestId("app-paused-banner")).toContainText(`${name} is paused since`);
  const refused = await add("Shopping");
  expect(refused.status()).toBe(409);
  expect(((await refused.json()) as { message: string }).message).toBe(`"${name}" is paused: its data can't be changed until it is resumed`);

  await page.goto(`/apps/${appId}`);
  await page.getByTestId("resume-app").click();
  await expect(page.getByTestId("app-paused")).toHaveCount(0);
  await expect(page.getByTestId("pause-app")).toBeVisible();
  expect((await add("Shopping")).status()).toBe(201);
  await page.goto(`/a/${appId}/note`);
  await expect(page.getByTestId("app-header")).toBeVisible();
  await expect(page.getByTestId("app-paused-banner")).toHaveCount(0);
});
