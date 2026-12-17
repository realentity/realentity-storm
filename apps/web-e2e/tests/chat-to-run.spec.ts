import { expect, test } from "@playwright/test";
import { CHAT_APP } from "../src/test-builder";
import { acronymOf } from "./support";

// M67-T5: from the chat to a run. A new idea in the builder's chat, said back as its plan, agreed, proposed as an App
// with its pipeline, saved; then tried (a dry run saves nothing) and run from its list's button, which keeps what it read.
// The model is scripted (src/test-builder.ts) and the feeds are read by the http.fetch stand-in (src/test-steps.ts).
test("from the chat to a run: briefed, proposed, saved, tried and run", async ({ page }) => {
  await page.goto("/builder");
  await page.getByTestId("builder-input").fill("A new idea to run: keep the new releases of the projects I follow, for me to read.");
  await page.getByTestId("builder-send").click();
  await expect(page.getByTestId("builder-plan").getByTestId("plan-app")).toContainText(`The App: ${CHAT_APP}`);
  await expect(page.getByTestId("builder-answer").last()).toContainText("agreed?");
  await expect(page.getByTestId("app-proposal")).toHaveCount(0);

  // Agreed: the App and its pipeline, one proposal, saved together.
  await page.getByTestId("builder-input").fill("Agreed: propose it.");
  await page.getByTestId("builder-send").click();
  const proposal = page.getByTestId("app-proposal");
  await expect(proposal).toHaveCount(1);
  await expect(proposal.getByTestId("app-proposal-part")).toHaveCount(2);
  await expect(proposal).toContainText(`App: ${CHAT_APP}`);
  // M74-T2c3: a pipeline is saved under its own title.
  await expect(proposal).toContainText("Pipeline: Read feeds");
  // M70-E1: the plan beside the chat follows it: both parts built, then saved.
  const beside = page.getByTestId("plan-beside");
  await expect(beside.getByTestId("plan-progress")).toHaveText("version 1, 2 of 2 built");
  await expect(beside.getByTestId("plan-part")).toHaveText([new RegExp(`App\\s*${CHAT_APP}\\s*built`), /Pipeline\s*Read feeds\s*built/]);
  await proposal.getByTestId("save-app-proposal").click();
  await expect(proposal).toContainText("Saved");
  await expect(beside.getByTestId("plan-part")).toHaveText([new RegExp(`App\\s*${CHAT_APP}\\s*saved`), /Pipeline\s*Read feeds\s*saved/]);
  await proposal.getByRole("link", { name: "Open the App" }).click();
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  const appId = new URL(page.url()).pathname.split("/").pop()!;
  await expect(page.getByTestId("pipelines-off").getByTestId("pipeline-off")).toHaveCount(1);
  // M67-T7: made in the chat, it has a checklist too: nothing to set up for a feed, its pipeline to try.
  const checklist = page.getByTestId("app-checklist");
  await expect(checklist.getByTestId("checklist-item").first()).toContainText('Try "Read feeds"');

  // Tried: a dry run of its pipeline is DONE, and keeps nothing.
  // Its acronym is its App's (test-builder.ts): titles may repeat.
  const pipelines = (await (await page.request.get("/api/pipelines")).json()) as { pipelineId: string; acronym: string }[];
  const pipeline = pipelines.find((p) => p.acronym === acronymOf(CHAT_APP))!;
  expect(pipeline).toBeDefined();
  await page.goto(`/pipelines/${pipeline.pipelineId}`);
  await page.getByRole("button", { name: "Dry run" }).click();
  await expect(page.getByText("DONE").first()).toBeVisible({ timeout: 20_000 });
  await page.goto(`/a/${appId}/release`);
  await expect(page.getByTestId("entity-row")).toHaveCount(0);

  // Run from its list's button: what the feed gave is kept, each release new, to read.
  await page.getByRole("button", { name: "Check now" }).click();
  await page.waitForURL(/\/runs\//);
  await expect(page.getByText("DONE").first()).toBeVisible({ timeout: 20_000 });
  await page.goto(`/a/${appId}/release`);
  await expect(page.getByTestId("entity-row")).toHaveCount(2);
  // M74-T4c: its stage by its title.
  await expect(page.getByTestId("entity-row").first().getByRole("cell", { name: "New", exact: true })).toHaveCount(1);

  // M72-E1: a change asked in the App's chat that would drop data: a field with a value isn't removed. Save says so,
  // naming the field, and nothing changes (M72-T7e: an App save never changes data).
  const rows = (await (await page.request.get(`/api/apps/${appId}/pages/release`)).json()) as { rows: { key: string }[] };
  const noted = await page.request.put(`/api/apps/${appId}/pages/release/${encodeURIComponent(rows.rows[0].key)}/values`, {
    data: { values: { note: "Read it first" } },
  });
  expect(noted.status(), await noted.text()).toBe(200);
  await page.goto(`/apps/${appId}`);
  await page.getByTestId("describe-change").click();
  await page.waitForURL(/\/builder\/[0-9a-f-]{36}$/);
  await page.getByTestId("builder-input").fill("Remove the note field from releases.");
  await page.getByTestId("builder-send").click();
  const removal = page.getByTestId("app-proposal");
  await expect(removal).toHaveCount(1);
  await removal.getByTestId("save-app-proposal").click();
  await expect(removal.getByRole("alert")).toContainText("release.note");
  await expect(removal.getByRole("alert")).toContainText("1 item has a value");
  await expect(removal).not.toContainText("Saved");
  const app = (await (await page.request.get(`/api/apps/${appId}`)).json()) as { source: string };
  expect(app.source).toContain("note: { type: longtext, mine: true }");
});
