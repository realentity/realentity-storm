import { expect, test, type Locator } from "@playwright/test";
import { acronymOf, startRun, unique } from "./support";

/** Type into a box and leave it: written into the YAML then. */
async function commit(box: Locator, value: string) {
  await box.fill(value);
  await box.press("Enter");
}

// M39-I1, M39-I2: an App and a pipeline given new titles in the editors; M74-T2c2: what refers to them does so by
// acronym, which stays, so nothing changes there, and it runs
test("an App and its pipeline given new titles: what names them by acronym is untouched; its run, editor and button still work", async ({ page }) => {
  const appName = unique("Shelf");
  const pipelineName = unique("Books in");
  const app = `title: ${appName}
types:
  Book:
    key: isbn
    fields:
      isbn: { type: text, required: true }
      title: { type: text }
pages:
  - list: Book
    actions:
      - { label: Fetch now, run: ${acronymOf(pipelineName)} }
`;
  const saved = await page.request.post("/api/bundles", {
    data: {
      text: `${app}---\ntitle: ${pipelineName}\napp: ${acronymOf(appName)}\nsteps:\n  - id: save\n    type: data.save\n    with:\n      type: Book\n      items:\n        - { isbn: "978-0", title: Dune }\n`,
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const appId = ((await (await page.request.get("/api/apps")).json()) as { appId: string; name: string }[]).find(
    (a) => a.name === appName,
  )!.appId;

  // The App renamed in the designer: its pipeline names it by its acronym, which stays, so nothing follows (M74-T2c1).
  const library = unique("Library");
  await page.goto(`/apps/${appId}/edit`);
  await commit(page.getByTestId("app-name"), library);
  await expect(page.getByTestId("app-check")).toContainText("No problems");
  await page.getByTestId("save-app").click();
  await page.waitForURL(`/apps/${appId}`);

  // Its pipeline still saves its entities, and its editor shows the new name.
  const pipelineId = ((await (await page.request.get("/api/pipelines")).json()) as { pipelineId: string; name: string }[]).find(
    (p) => p.name === pipelineName,
  )!.pipelineId;
  const run = await startRun(page, pipelineId);
  await page.goto(`/runs/${run.runId}`);
  await expect(page.getByText("DONE").first()).toBeVisible({ timeout: 20_000 });
  await page.goto(`/a/${appId}/Book`);
  await expect(page.getByTestId("entity-row")).toHaveCount(1);
  await page.goto(`/pipelines/${pipelineId}/edit`);
  // M72-T10: the App it is in, by id, under its name now.
  await expect(page.getByTestId("pipeline-app")).toHaveValue(appId);
  await expect(page.getByTestId("pipeline-app").locator("option:checked")).toHaveText(`in ${library}`);

  // The pipeline given a new title on its cards: the App's button names it by its acronym, which stays, and starts it.
  const fetched = unique("Books fetched");
  await commit(page.getByTestId("pipeline-name"), fetched);
  await page.getByTestId("save").click();
  await page.waitForURL(`/pipelines/${pipelineId}`);
  await page.goto(`/a/${appId}/Book`);
  await page.getByRole("button", { name: "Fetch now" }).click();
  await expect(page).toHaveURL(/\/runs\//);
  const runs = (await (await page.request.get(`/api/runs?pipelineId=${pipelineId}`)).json()) as unknown[];
  expect(runs).toHaveLength(2);
});
