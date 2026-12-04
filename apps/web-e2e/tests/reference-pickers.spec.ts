import { expect, test, type Page } from "@playwright/test";
import type { AppDetailView, PipelineDetailView } from "@realentity/storm-shared";
import { createPipeline, unique } from "./support";

const appSource = (name: string) => `name: ${name}
types:
  Book:
    key: title
    fields:
      title: { type: text, required: true }
`;
const pipelineSource = (name: string, more = "", steps = "") => `name: ${name}
${more}steps:
${steps}  - id: tell
    type: notify.telegram
    with: { text: "Done" }
`;

async function createApp(page: Page, source: string): Promise<AppDetailView> {
  const response = await page.request.post("/api/apps", { data: { source } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json()) as AppDetailView;
}

async function current(page: Page, pipelineId: string) {
  const pipeline = (await (await page.request.get(`/api/pipelines/${pipelineId}`)).json()) as PipelineDetailView;
  return { version: pipeline.currentVersion, definition: pipeline.current!.definition };
}

/** Saved from the editor, asked nothing. */
async function save(page: Page, pipelineId: string) {
  await page.getByTestId("save").click();
  await page.waitForURL(`/pipelines/${pipelineId}`);
}

// M72-T10 (references by id): what a card names is picked from a list, shown and bound by id; a save asks nothing of it
test.describe("reference pickers", () => {
  test("its App: shown by id, another picked or none, saved so without a question", async ({ page }) => {
    const shelf = await createApp(page, appSource(unique("Shelf picked")));
    const library = await createApp(page, appSource(unique("Library picked")));
    const pipeline = await createPipeline(page, pipelineSource(unique("Books picked"), `app: ${shelf.name}\n`));
    const app = page.getByTestId("pipeline-app");

    await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);
    await expect(app).toHaveValue(shelf.appId);
    await app.selectOption({ label: `in ${library.name}` });
    await save(page, pipeline.pipelineId);
    const moved = await current(page, pipeline.pipelineId);
    expect([moved.version, moved.definition.app, moved.definition.refs?.appId]).toEqual([2, library.name, library.appId]);

    await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);
    await expect(app).toHaveValue(library.appId);
    await app.selectOption({ label: "in no App" });
    await save(page, pipeline.pipelineId);
    const none = await current(page, pipeline.pipelineId);
    expect([none.version, none.definition.app, none.definition.refs?.appId]).toEqual([3, undefined, undefined]);
  });

  test("a trigger's pipeline: one bound to none says so; the one picked is bound by id and its name written", async ({ page }) => {
    const digestName = unique("Digest picked");
    const after = await createPipeline(page, pipelineSource(unique("After picked"), `trigger: { on: run.finished, pipeline: ${digestName} }\n`));
    const digest = await createPipeline(page, pipelineSource(digestName));
    const other = await createPipeline(page, pipelineSource(unique("Other picked")));
    const tried = unique("Only tried");
    const dryRun = await page.request.post("/api/pipelines/dry-run", { data: { source: pipelineSource(tried) } });
    expect(dryRun.status(), await dryRun.text()).toBe(202);
    const which = page.getByTestId("event-pipeline");

    // Named when there was none: bound to none, though one has the name now.
    await page.goto(`/pipelines/${after.pipelineId}/edit`);
    await expect(which).toHaveValue("");
    await expect(which.locator("option:checked")).toHaveText(`"${digestName}": no pipeline`);
    // Its list: the saved pipelines, not itself, nor one only dry-run.
    await expect(which.locator("option", { hasText: other.name })).toHaveCount(1);
    await expect(which.locator("option", { hasText: after.name })).toHaveCount(0);
    await expect(which.locator("option", { hasText: tried })).toHaveCount(0);
    await which.selectOption({ label: digestName });
    await expect(which).toHaveValue(digest.pipelineId);
    await save(page, after.pipelineId);
    expect((await current(page, after.pipelineId)).definition.refs?.pipelines).toEqual({ [digestName]: digest.pipelineId });

    // Another picked: its name is written in the text, and it is bound.
    await page.goto(`/pipelines/${after.pipelineId}/edit`);
    await expect(which).toHaveValue(digest.pipelineId);
    await which.selectOption({ label: other.name });
    await save(page, after.pipelineId);
    const moved = await current(page, after.pipelineId);
    expect(moved.definition.trigger).toMatchObject({ on: "run.finished", pipeline: other.name });
    expect(moved.definition.refs?.pipelines).toEqual({ [other.name]: other.pipelineId });

    // None picked: the name stays, bound to none.
    await page.goto(`/pipelines/${after.pipelineId}/edit`);
    await which.selectOption({ label: `"${other.name}": no pipeline` });
    await save(page, after.pipelineId);
    expect((await current(page, after.pipelineId)).definition.refs?.pipelines).toEqual({});
  });

  test("while the text doesn't compile, what was picked is still shown; an App it names that isn't one says so", async ({ page }) => {
    const shelf = await createApp(page, appSource(unique("Shelf broken")));
    const library = await createApp(page, appSource(unique("Library broken")));
    const first = await createPipeline(page, pipelineSource(unique("First broken")));
    const second = await createPipeline(page, pipelineSource(unique("Second broken")));
    const pipeline = await createPipeline(
      page,
      pipelineSource(unique("Books broken"), `app: ${shelf.name}\ntrigger: { on: run.finished, pipeline: ${first.name} }\n`),
    );
    const yaml = page.getByTestId("pipeline-source");
    const app = page.getByTestId("pipeline-app");

    await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);
    await expect(page.getByTestId("event-pipeline")).toHaveValue(first.pipelineId);
    await page.getByTestId("pipeline-tab-yaml").click();
    await yaml.fill((await yaml.inputValue()).replace("type: notify.telegram", "type: no.such.step"));
    await page.getByTestId("pipeline-tab-cards").click();
    await expect(page.getByTestId("card-issue").first()).toBeVisible();

    await app.selectOption({ label: `in ${library.name}` });
    await expect(app).toHaveValue(library.appId);
    await page.getByTestId("event-pipeline").selectOption({ label: second.name });
    await expect(page.getByTestId("event-pipeline")).toHaveValue(second.pipelineId);

    await page.getByTestId("pipeline-tab-yaml").click();
    await yaml.fill((await yaml.inputValue()).replace(`app: ${library.name}`, "app: No such App"));
    await page.getByTestId("pipeline-tab-cards").click();
    await expect(app.locator("option:checked")).toHaveText("in No such App, which isn't an App of yours");
  });

  test("a flow.later's pipeline: picked from the list, its name written in the input, bound by id", async ({ page }) => {
    const remind = await createPipeline(page, pipelineSource(unique("Remind picked"), "trigger: { on: flow.later }\n"));
    const later = await createPipeline(
      page,
      pipelineSource(unique("Later picked"), "", '  - id: later\n    type: flow.later\n    with: { pipeline: Nothing yet, after: 1d }\n'),
    );
    const card = page.locator('[data-step="later"]');

    await page.goto(`/pipelines/${later.pipelineId}/edit`);
    await expect(card.getByTestId("later-pipeline")).toHaveValue("");
    await card.getByTestId("later-pipeline").selectOption({ label: remind.name });
    await expect(card.getByTestId("input-pipeline")).toHaveValue(remind.name);
    await save(page, later.pipelineId);
    expect((await current(page, later.pipelineId)).definition.refs?.pipelines).toEqual({ [remind.name]: remind.pipelineId });
  });
});
