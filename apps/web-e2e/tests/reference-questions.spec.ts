import { expect, test, type Page } from "@playwright/test";
import type { AppDetailView, PipelineDetailView } from "@realentity/storm-shared";
import { acronymOf, createPipeline, unique } from "./support";

const appSource = (name: string, run = "") => `title: ${name}
types:
  book:
    key: title
    fields:
      title: { type: text, required: true }
${run ? `pages:\n  - list: book\n    actions:\n      - { label: Start, run: ${run} }\n` : ""}`;
const pipelineSource = (name: string, more = "") => `title: ${name}
${more}steps:
  - id: tell
    type: notify.telegram
    with: { text: "Done" }
`;

async function createApp(page: Page, source: string): Promise<AppDetailView> {
  const response = await page.request.post("/api/apps", { data: { source } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as AppDetailView;
}

async function pipelineOf(page: Page, pipelineId: string): Promise<PipelineDetailView> {
  return (await (await page.request.get(`/api/pipelines/${pipelineId}`)).json()) as PipelineDetailView;
}

/** The App its text names, written by hand on the YAML tab: not picked, so a save asks. */
async function writeApp(page: Page, from: string, to: string): Promise<void> {
  await page.getByTestId("pipeline-tab-yaml").click();
  const yaml = page.getByTestId("pipeline-source");
  await yaml.fill((await yaml.inputValue()).replace(`app: ${from}`, `app: ${to}`));
}

// M72-T10 (references by id): what a save or a dry run asks first is a selector each; nothing binds itself
test.describe("reference questions", () => {
  test("the pipeline editor's save asks which App it is in when its text names another, and saves it in the one chosen", async ({ page }) => {
    const shelf = await createApp(page, appSource(unique("Shelf")));
    const library = await createApp(page, appSource(unique("Library")));
    const pipeline = await createPipeline(page, pipelineSource(unique("Books in"), `app: ${shelf.acronym}\n`));

    await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);
    await writeApp(page, shelf.acronym, library.acronym);
    await page.getByTestId("save").click();
    const asked = page.getByTestId("reference-questions");
    await expect(asked).toContainText(`It is in "${shelf.name}", and the text names "${library.acronym}", another App of yours: choose its App`);
    await expect(page.getByTestId("reference-answer")).toBeDisabled();
    await asked.getByLabel(`"${library.name}", the App it names`).check();
    await page.getByTestId("reference-answer").click();
    await page.waitForURL(`/pipelines/${pipeline.pipelineId}`);
    expect((await pipelineOf(page, pipeline.pipelineId)).current?.definition.refs?.appId).toBe(library.appId);
  });

  test("Don't save leaves it as it was", async ({ page }) => {
    const shelf = await createApp(page, appSource(unique("Shelf kept")));
    const library = await createApp(page, appSource(unique("Library kept")));
    const pipeline = await createPipeline(page, pipelineSource(unique("Books kept"), `app: ${shelf.acronym}\n`));

    await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);
    await writeApp(page, shelf.acronym, library.acronym);
    await page.getByTestId("save").click();
    await expect(page.getByTestId("reference-questions")).toBeVisible();
    await page.getByRole("button", { name: "Don't save" }).click();
    await expect(page.getByTestId("reference-questions")).toHaveCount(0);
    await expect(page.locator(".alert-danger")).toHaveCount(0);
    expect((await pipelineOf(page, pipeline.pipelineId)).currentVersion).toBe(1);
  });

  test("what was asked goes once the text it was asked of changes, in the editor and the designer", async ({ page }) => {
    const shelf = await createApp(page, appSource(unique("Shelf changed")));
    const library = await createApp(page, appSource(unique("Library changed")));
    const pipeline = await createPipeline(page, pipelineSource(unique("Books changed"), `app: ${shelf.acronym}\n`));

    await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);
    await writeApp(page, shelf.acronym, library.acronym);
    await page.getByTestId("save").click();
    await expect(page.getByTestId("reference-questions")).toBeVisible();
    await writeApp(page, library.acronym, shelf.acronym);
    await expect(page.getByTestId("reference-questions")).toHaveCount(0);

    const fetchName = unique("Fetch changed");
    const app = await createApp(page, appSource(unique("Reading changed"), acronymOf(fetchName)));
    await createPipeline(page, pipelineSource(fetchName, `app: ${app.acronym}\n`));
    await page.goto(`/apps/${app.appId}/edit`);
    await page.getByTestId("tab-yaml").click();
    await page.getByTestId("app-source").fill(`${appSource(app.name, acronymOf(fetchName))}icon: book\n`);
    await page.getByTestId("save-app").click();
    await expect(page.getByTestId("reference-questions")).toBeVisible();
    await page.getByTestId("app-source").fill(`${appSource(app.name, acronymOf(fetchName))}icon: list\n`);
    await expect(page.getByTestId("reference-questions")).toHaveCount(0);
  });

  test("a dry run asks for a reference that named no pipeline when it was saved; the save after it goes with the answer", async ({ page }) => {
    // M77-T3c1: in one App, naming each other bare.
    const work = `app: ${(await createApp(page, `title: ${unique("Work digest")}\n`)).acronym}\n`;
    const digestName = unique("Digest");
    const after = await createPipeline(page, pipelineSource(unique("After digest"), `${work}trigger: { on: run.finished, pipeline: ${acronymOf(digestName)} }\n`));
    const digest = await createPipeline(page, pipelineSource(digestName, work));

    await page.goto(`/pipelines/${after.pipelineId}/edit`);
    await expect(page.getByTestId("dry-run")).toBeEnabled();
    await page.getByTestId("dry-run").click();
    const asked = page.getByTestId("reference-questions");
    await expect(asked).toContainText(`"${acronymOf(digestName)}" named no pipeline when this was saved, and names one now: choose whether it is the one`);
    await asked.getByLabel(`"${digestName}", the pipeline it names`).check();
    await page.getByRole("button", { name: "Dry run with these" }).click();
    await expect(page.getByTestId("dry-run-status")).toBeVisible();
    // The check goes with the answer too: it says the question no more.
    await expect(page.getByText("choose whether it is the one")).toHaveCount(0);

    // Saved with what was chosen for the same text: not asked again.
    await page.getByTestId("save").click();
    await page.waitForURL(`/pipelines/${after.pipelineId}`);
    const saved = await pipelineOf(page, after.pipelineId);
    expect(saved.current?.definition.refs?.pipelines).toEqual({ [acronymOf(digestName)]: digest.pipelineId });
    expect(saved.current?.changeSummary).toContain(`"${acronymOf(digestName)}" is the pipeline "${digestName}"`);
  });

  test("trying up to a step asks the same, and tries with the answer", async ({ page }) => {
    const work = `app: ${(await createApp(page, `title: ${unique("Work tried")}\n`)).acronym}\n`;
    const digestName = unique("Digest tried");
    const after = await createPipeline(page, pipelineSource(unique("After tried"), `${work}trigger: { on: run.finished, pipeline: ${acronymOf(digestName)} }\n`));
    await createPipeline(page, pipelineSource(digestName, work));

    await page.goto(`/pipelines/${after.pipelineId}/edit`);
    await page.getByTestId("try-here").first().click();
    const asked = page.getByTestId("reference-questions");
    await expect(asked).toContainText(`"${acronymOf(digestName)}" named no pipeline when this was saved`);
    await asked.getByLabel("No pipeline: it starts none until one is chosen").check();
    await page.getByRole("button", { name: "Try with these" }).click();
    await expect(page.getByTestId("dry-run-status")).toBeVisible();
    await expect(asked).toHaveCount(0);
    expect((await pipelineOf(page, after.pipelineId)).draft?.definition.refs?.pipelines).toEqual({});
  });

  test("the designer's save asks which pipeline a button runs; no pipeline keeps it starting none", async ({ page }) => {
    const fetchName = unique("Fetch");
    const app = await createApp(page, appSource(unique("Reading"), acronymOf(fetchName)));
    await createPipeline(page, pipelineSource(fetchName, `app: ${app.acronym}\n`));

    // A change: one with none asks nothing to save.
    await page.goto(`/apps/${app.appId}/edit`);
    await page.getByTestId("tab-yaml").click();
    await page.getByTestId("app-source").fill(`${appSource(app.name, acronymOf(fetchName))}icon: book\n`);
    await page.getByTestId("save-app").click();
    const asked = page.getByTestId("reference-questions");
    await expect(asked).toContainText(`"${acronymOf(fetchName)}" named no pipeline when this was saved, and names one now: choose whether it is the one`);
    await asked.getByLabel("No pipeline: it starts none until one is chosen").check();
    await page.getByTestId("reference-answer").click();
    await page.waitForURL(`/apps/${app.appId}`);

    // Still bound to none: another save asks again.
    const again = await page.request.put(`/api/apps/${app.appId}`, { data: { source: appSource(app.name, acronymOf(fetchName)) } });
    expect(((await again.json()) as { message: string }).message).toContain(`"${acronymOf(fetchName)}" named no pipeline when this was saved`);
    expect(again.status()).toBe(409);
  });
});
