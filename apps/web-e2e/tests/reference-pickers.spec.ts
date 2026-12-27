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
const pipelineSource = (name: string, more = "", steps = "") => `title: ${name}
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
  test("its App: shown by id, another picked, saved so without a question; none is no choice (M77)", async ({ page }) => {
    const shelf = await createApp(page, appSource(unique("Shelf picked")));
    const library = await createApp(page, appSource(unique("Library picked")));
    const pipeline = await createPipeline(page, pipelineSource(unique("Books picked"), `app: ${shelf.acronym}\n`));
    const app = page.getByTestId("pipeline-app");

    await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);
    await expect(app).toHaveValue(shelf.appId);
    await app.selectOption({ label: `in ${library.name}` });
    await save(page, pipeline.pipelineId);
    const moved = await current(page, pipeline.pipelineId);
    expect([moved.version, moved.definition.app, moved.definition.refs?.appId]).toEqual([2, library.acronym, library.appId]);

    await page.goto(`/pipelines/${pipeline.pipelineId}/edit`);
    await expect(app).toHaveValue(library.appId);
    await expect(app.locator("option", { hasText: "in no App" })).toBeDisabled();
  });

  test("a trigger's pipeline: one bound to none says so; the one picked is bound by id and its acronym written", async ({ page }) => {
    // M77-T3c1: in one App, naming each other bare.
    const work = `app: ${(await createApp(page, `title: ${unique("Work picked")}\n`)).acronym}\n`;
    const digestName = unique("Digest picked");
    const digestRef = acronymOf(digestName);
    const after = await createPipeline(page, pipelineSource(unique("After picked"), `${work}trigger: { on: run.finished, pipeline: ${digestRef} }\n`));
    const digest = await createPipeline(page, pipelineSource(digestName, work));
    const other = await createPipeline(page, pipelineSource(unique("Other picked"), work));
    const tried = unique("Only tried");
    const dryRun = await page.request.post("/api/pipelines/dry-run", { data: { source: pipelineSource(tried, work) } });
    expect(dryRun.status(), await dryRun.text()).toBe(202);
    const which = page.getByTestId("event-pipeline");

    // Named when there was none: bound to none, though one has the acronym now.
    await page.goto(`/pipelines/${after.pipelineId}/edit`);
    await expect(which).toHaveValue("");
    await expect(which.locator("option:checked")).toHaveText(`"${digestRef}": no pipeline`);
    // Its list: the saved pipelines, not itself, nor one only dry-run.
    await expect(which.locator("option", { hasText: other.name })).toHaveCount(1);
    await expect(which.locator("option", { hasText: after.name })).toHaveCount(0);
    await expect(which.locator("option", { hasText: tried })).toHaveCount(0);
    await which.selectOption({ label: digestName });
    await expect(which).toHaveValue(digest.pipelineId);
    await save(page, after.pipelineId);
    expect((await current(page, after.pipelineId)).definition.refs?.pipelines).toEqual({ [digestRef]: digest.pipelineId });

    // Another picked: its acronym is written in the text (M74-T2c2), and it is bound.
    await page.goto(`/pipelines/${after.pipelineId}/edit`);
    await expect(which).toHaveValue(digest.pipelineId);
    await which.selectOption({ label: other.name });
    await save(page, after.pipelineId);
    const moved = await current(page, after.pipelineId);
    expect(moved.definition.trigger).toMatchObject({ on: "run.finished", pipeline: other.acronym });
    expect(moved.definition.refs?.pipelines).toEqual({ [other.acronym]: other.pipelineId });

    // None picked: the acronym stays, bound to none.
    await page.goto(`/pipelines/${after.pipelineId}/edit`);
    await which.selectOption({ label: `"${other.acronym}": no pipeline` });
    await save(page, after.pipelineId);
    expect((await current(page, after.pipelineId)).definition.refs?.pipelines).toEqual({});
  });

  test("while the text doesn't compile, what was picked is still shown; an App it names that isn't one says so", async ({ page }) => {
    const shelf = await createApp(page, appSource(unique("Shelf broken")));
    const library = await createApp(page, appSource(unique("Library broken")));
    const first = await createPipeline(page, pipelineSource(unique("First broken"), `app: ${shelf.acronym}\n`));
    const second = await createPipeline(page, pipelineSource(unique("Second broken"), `app: ${shelf.acronym}\n`));
    const pipeline = await createPipeline(
      page,
      pipelineSource(unique("Books broken"), `app: ${shelf.acronym}\ntrigger: { on: run.finished, pipeline: ${first.acronym} }\n`),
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
    await yaml.fill((await yaml.inputValue()).replace(`app: ${library.acronym}`, "app: no_such_app"));
    await page.getByTestId("pipeline-tab-cards").click();
    await expect(app.locator("option:checked")).toHaveText("in no_such_app, which isn't an App of yours");
  });

  test("a flow.later's pipeline: picked from the list, its acronym written in the input, bound by id", async ({ page }) => {
    const work = `app: ${(await createApp(page, `title: ${unique("Work later")}\n`)).acronym}\n`;
    const remind = await createPipeline(page, pipelineSource(unique("Remind picked"), `${work}trigger: { on: flow.later }\n`));
    const later = await createPipeline(
      page,
      pipelineSource(unique("Later picked"), work, '  - id: later\n    type: flow.later\n    with: { pipeline: nothing_yet, after: 1d }\n'),
    );
    const card = page.locator('[data-step="later"]');

    await page.goto(`/pipelines/${later.pipelineId}/edit`);
    await expect(card.getByTestId("later-pipeline")).toHaveValue("");
    await card.getByTestId("later-pipeline").selectOption({ label: remind.name });
    await expect(card.getByTestId("input-pipeline")).toHaveValue(remind.acronym);
    await save(page, later.pipelineId);
    expect((await current(page, later.pipelineId)).definition.refs?.pipelines).toEqual({ [remind.acronym]: remind.pipelineId });
  });

  test("an App's buttons in the designer: what each starts shown by id; one picked is written in the YAML and bound, saved without a question", async ({
    page,
  }) => {
    const fetchName = unique("Fetch picked");
    const fetchRef = acronymOf(fetchName);
    const app = await createApp(page, appSource(unique("Reading picked"), fetchRef));
    const fetch = await createPipeline(page, pipelineSource(fetchName, `app: ${app.acronym}\n`));
    const other = await createPipeline(page, pipelineSource(unique("Other button"), `app: ${app.acronym}\n`));
    const which = page.getByTestId("button-pipeline");

    // Saved when there was none of its acronym: bound to none, and Save would ask.
    await page.goto(`/apps/${app.appId}/edit`);
    await expect(which).toHaveValue("");
    await expect(which.locator("option:checked")).toHaveText(`"${fetchRef}": no pipeline`);
    await expect(page.getByTestId("app-asked")).toContainText(`"${fetchRef}" named no pipeline when this was saved`);

    await which.selectOption({ label: fetchName });
    await expect(which).toHaveValue(fetch.pipelineId);
    await expect(page.getByTestId("app-asked")).toHaveCount(0);
    await expect(page.getByTestId("app-changes")).toContainText(`"${fetchRef}" is the pipeline "${fetchName}"`);
    await page.getByTestId("save-app").click();
    await page.waitForURL(`/apps/${app.appId}`);
    // Bound: saved again as it is, nothing changes and nothing is asked.
    expect((await page.request.put(`/api/apps/${app.appId}`, { data: { source: appSource(app.name, fetchRef) } })).status()).toBe(422);

    // Another picked: its acronym in each button that named the first, and bound.
    await page.goto(`/apps/${app.appId}/edit`);
    await expect(which).toHaveValue(fetch.pipelineId);
    await which.selectOption({ label: other.name });
    await page.getByTestId("tab-yaml").click();
    await expect(page.getByTestId("app-source")).toHaveValue(new RegExp(`run: ${other.acronym}`));
    await page.getByTestId("save-app").click();
    await page.waitForURL(`/apps/${app.appId}`);
    expect((await page.request.put(`/api/apps/${app.appId}`, { data: { source: appSource(app.name, other.acronym) } })).status()).toBe(422);
  });

  test("a button picked, another asked on Save: the answer goes with the pick; only saved pipelines are listed", async ({ page }) => {
    const fetchName = unique("Fetch both");
    const digestName = unique("Digest both");
    const source = (name: string) =>
      `${appSource(name)}pages:\n  - list: book\n    actions:\n      - { label: Fetch, run: ${acronymOf(fetchName)} }\n      - { label: Digest, run: ${acronymOf(digestName)} }\n`;
    const app = await createApp(page, source(unique("Reading both")));
    const own = `app: ${app.acronym}\n`;
    const fetch = await createPipeline(page, pipelineSource(fetchName, own));
    const digest = await createPipeline(page, pipelineSource(digestName, own));
    const tried = unique("Only tried button");
    const dryRun = await page.request.post("/api/pipelines/dry-run", { data: { source: pipelineSource(tried, own) } });
    expect(dryRun.status(), await dryRun.text()).toBe(202);

    await page.goto(`/apps/${app.appId}/edit`);
    const fetchPick = page.locator(`[data-testid="app-button-run"][data-run="${acronymOf(fetchName)}"]`).getByTestId("button-pipeline");
    await expect(fetchPick.locator("option", { hasText: digestName })).toHaveCount(1);
    await expect(fetchPick.locator("option", { hasText: tried })).toHaveCount(0);
    await fetchPick.selectOption({ label: fetchName });

    // Save asks only of the one not picked; answered, it saves both.
    await page.getByTestId("save-app").click();
    const asked = page.getByTestId("reference-questions");
    await expect(asked.getByTestId("reference-question")).toHaveCount(1);
    await expect(asked).toContainText(`"${acronymOf(digestName)}" named no pipeline when this was saved`);
    await asked.getByLabel(`"${digestName}", the pipeline it names`).check();
    await page.getByTestId("reference-answer").click();
    await page.waitForURL(`/apps/${app.appId}`);
    expect((await page.request.put(`/api/apps/${app.appId}`, { data: { source: source(app.name) } })).status()).toBe(422);
    const check = (await (await page.request.post("/api/apps/check", { data: { source: source(app.name), appId: app.appId } })).json()) as {
      buttons: Record<string, string>;
    };
    expect(check.buttons).toEqual({ [acronymOf(fetchName)]: fetch.pipelineId, [acronymOf(digestName)]: digest.pipelineId });
  });

  test("a new App's button: the pipeline of its acronym shown; none picked, it is saved bound to none", async ({ page }) => {
    // M77-T3c1: another App's, by its path.
    const work = await createApp(page, `title: ${unique("Work new")}\n`);
    const fetchName = unique("Fetch new");
    const fetchRef = `${work.acronym}/${acronymOf(fetchName)}`;
    const fetch = await createPipeline(page, pipelineSource(fetchName, `app: ${work.acronym}\n`));
    const name = unique("Reading new");

    await page.goto("/apps/new");
    await page.getByTestId("start-empty").click();
    await page.getByTestId("tab-yaml").click();
    await page.getByTestId("app-source").fill(appSource(name, fetchRef));
    const which = page.getByTestId("button-pipeline");
    await expect(which).toHaveValue(fetch.pipelineId);
    await which.selectOption({ label: `"${fetchRef}": no pipeline` });
    await page.getByTestId("save-app").click();
    await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
    const appId = page.url().split("/").at(-1)!;

    const check = (await (await page.request.post("/api/apps/check", { data: { source: appSource(name, fetchRef), appId } })).json()) as {
      buttons: Record<string, string>;
      asked: string[];
    };
    expect(check.buttons).toEqual({});
    expect(check.asked).toEqual([`"${fetchRef}" named no pipeline when this was saved, and names one now: choose whether it is the one`]);
  });

  test("a draft's designer has no button pickers: Save all keeps them as they are held", async ({ page }) => {
    const work = await createApp(page, `title: ${unique("Work draft")}\n`);
    const fetchName = unique("Fetch draft");
    const fetchRef = `${work.acronym}/${acronymOf(fetchName)}`;
    await createPipeline(page, pipelineSource(fetchName, `app: ${work.acronym}\n`));
    const app = await createApp(page, appSource(unique("Reading draft"), fetchRef));
    await page.goto(`/apps/${app.appId}/edit`);
    await expect(page.getByTestId("app-buttons")).toBeVisible();

    // A draft of it: the App as it was first saved, opened from Restore.
    const saved = await page.request.put(`/api/apps/${app.appId}`, { data: { source: `${appSource(app.name, fetchRef)}icon: book\n` } });
    expect(saved.status(), await saved.text()).toBe(200);
    const { points } = (await (await page.request.get(`/api/apps/${app.appId}/restore?offset=0&limit=5`)).json()) as { points: { savePointId: string }[] };
    const restored = await page.request.post(`/api/apps/${app.appId}/restore`, { data: { savePointId: points.at(-1)!.savePointId } });
    expect(restored.status(), await restored.text()).toBe(201);
    const { draftId } = (await restored.json()) as { draftId: string };
    await page.goto(`/apps/${app.appId}/edit?draft=${draftId}`);
    await expect(page.getByTestId("draft-note")).toBeVisible();
    await expect(page.getByTestId("app-buttons")).toHaveCount(0);
  });
});
