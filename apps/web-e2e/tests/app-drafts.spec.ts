import { expect, test, type Page } from "@playwright/test";
import type { AppDraftSummaryView, AppDraftView } from "@realentity/storm-shared";
import { unique } from "./support";

// M72-T2: an App proposed in a chat is its draft until saved: on the Apps page, gone on with in its chat, saved over
// what changed meanwhile only when the user says so, discarded asking first. The model is scripted (src/test-builder.ts).

/** A chat that proposed a new App named `name`: its brief agreed, the App and its pipeline proposed. */
async function proposed(page: Page, name: string) {
  await page.goto("/builder");
  await page.getByTestId("builder-input").fill(`A new idea to run as ${name}: keep the new releases of the projects I follow.`);
  await page.getByTestId("builder-send").click();
  await expect(page.getByTestId("builder-answer").last()).toContainText("agreed?");
  // M72-T5: what building the plan costs, about, before it is agreed.
  await expect(page.getByTestId("plan-estimate")).toHaveText("About $0.24 to $0.40 to build the 2 parts still planned (a rough estimate).");
  await page.getByTestId("builder-input").fill("Agreed: propose it.");
  await page.getByTestId("builder-send").click();
  await expect(page.getByTestId("app-proposal")).toHaveCount(1);
  await page.waitForURL(/\/builder\/[0-9a-f-]{36}$/);
  return page.url();
}

async function draftOf(page: Page, name: string): Promise<AppDraftSummaryView> {
  const drafts = (await (await page.request.get("/api/app-drafts")).json()) as AppDraftSummaryView[];
  const draft = drafts.find((d) => d.name === name);
  expect(draft).toBeDefined();
  return draft!;
}

test("a proposed App is a draft on the Apps page, gone on with in its chat; saved over what changed meanwhile only when asked", async ({ page }) => {
  const name = unique("Draft releases");
  const chatUrl = await proposed(page, name);

  await page.goto("/apps");
  const card = page.getByTestId("app-draft-card").filter({ hasText: `Draft: ${name}` });
  await expect(card).toContainText("new App");
  await expect(card).toContainText(`Pipelines: ${name} · Read feeds`);
  await card.getByTestId("app-draft-continue").click();
  await page.waitForURL(chatUrl);
  const proposal = page.getByTestId("app-proposal");
  await expect(proposal).toHaveCount(1);
  // M72-T4: checked when its message ended.
  await expect(proposal.getByTestId("proposal-check")).toHaveText("Checked when proposed: it fits together. Nothing was run.");
  // M72-T5: what it cost so far, of what the chat may.
  await expect(page.getByText("of this chat's $5.00")).toBeVisible();
  // M72-T3: beside the chat, the plan's parts are built: they are in the draft.
  const beside = page.getByTestId("plan-beside");
  await expect(beside.getByTestId("plan-progress")).toHaveText("version 1, 2 of 2 built");
  await expect(beside.getByTestId("plan-estimate")).toHaveCount(0);
  await expect(beside.getByTestId("plan-part")).toHaveText([new RegExp(`App\\s*${name}\\s*built`), /Pipeline\s*Read feeds\s*built/]);

  // Meanwhile an App of that name is saved (as an import would): Save all says so and saves only when told.
  const draft = (await (await page.request.get(`/api/app-drafts/${(await draftOf(page, name)).draftId}`)).json()) as AppDraftView;
  expect((await page.request.post("/api/apps", { data: { source: draft.source } })).ok()).toBe(true);
  await proposal.getByTestId("save-app-proposal").click();
  const conflict = proposal.getByTestId("app-proposal-conflict");
  await expect(conflict).toContainText(`"${name}" changed since this draft began`);
  await expect(conflict).toContainText(`an App named "${name}" was saved meanwhile`);
  await conflict.getByTestId("save-app-over-changes").click();
  await expect(proposal).toContainText("Saved");
  await expect(conflict).toHaveCount(0);
  await expect(beside.getByTestId("plan-part")).toHaveText([new RegExp(`App\\s*${name}\\s*saved`), /Pipeline\s*Read feeds\s*saved/]);

  await page.goto("/apps");
  await expect(page.getByTestId("app-draft-card").filter({ hasText: `Draft: ${name}` })).toHaveCount(0);
  await expect(page.getByTestId("app-card").filter({ hasText: name })).toHaveCount(1);
});

// M72-T4: Save all asks, as the designer does, when another App's use would no longer fit
test("Save all asks about the other Apps that read what it changes, together with what changed meanwhile", async ({ page }) => {
  const name = unique("Read releases");
  await proposed(page, name);
  const draft = (await (await page.request.get(`/api/app-drafts/${(await draftOf(page, name)).draftId}`)).json()) as AppDraftView;
  const create = async (source: string) => {
    const created = await page.request.post("/api/apps", { data: { source } });
    expect(created.status(), await created.text()).toBe(201);
  };
  // Meanwhile: an App of that name, with a field the draft doesn't have, and another App that reads it.
  await create(draft.source.replace("    fields:\n", "    fields:\n      size: { type: text }\n"));
  const report = unique("Release report");
  await create(`name: ${report}
types:
  Line:
    key: id
    fields: { id: { type: text } }
uses:
  Release:
    from: { app: ${name}, type: Release }
    fields: [title, size]
`);

  const proposal = page.getByTestId("app-proposal");
  await proposal.getByTestId("save-app-proposal").click();
  const conflict = proposal.getByTestId("app-proposal-conflict");
  await expect(conflict).toContainText(`an App named "${name}" was saved meanwhile`);
  await expect(conflict.getByTestId("used-by-list")).toHaveText(`${report} reads its Release (title, size): it has no field "size"`);
  await conflict.getByRole("button", { name: "Keep them, don't save" }).click();
  await expect(conflict).toHaveCount(0);
  await proposal.getByTestId("save-app-proposal").click();
  await conflict.getByTestId("save-app-over-changes").click();
  // M72-T6: then, on its own, what it removes.
  await expect(conflict).toContainText(`Saving "${name}" removes or affects saved data`);
  await expect(conflict.getByTestId("loss-list")).toHaveText("Release.size removed");
  await expect(conflict.getByTestId("used-by-list")).toHaveCount(0);
  await conflict.getByRole("button", { name: "Don't save" }).click();
  await expect(conflict).toHaveCount(0);
  expect((await draftOf(page, name)).status).toBe("open");
  await proposal.getByTestId("save-app-proposal").click();
  await conflict.getByTestId("save-app-over-changes").click();
  await expect(conflict.getByTestId("loss-list")).toBeVisible();
  await conflict.getByTestId("save-app-over-changes").click();
  await expect(proposal).toContainText("Saved");
  await expect(proposal.getByTestId("proposal-check")).toHaveCount(0);
});

test("a draft opened in the designer: a change made there kept as its version, then saved with its pipelines", async ({ page }) => {
  const name = unique("Designed releases");
  await proposed(page, name);
  await page.goto("/apps");
  await page.getByTestId("app-draft-card").filter({ hasText: `Draft: ${name}` }).getByTestId("app-draft-design").click();
  await page.waitForURL(/\/apps\/new\?draft=[0-9a-f-]{36}$/);
  await expect(page.getByTestId("draft-note")).toContainText(`the draft of the new App "${name}", version 1`);
  await expect(page.getByTestId("draft-note")).toContainText(`Save all saves its pipelines too: ${name} · Read feeds`);
  await expect(page.getByTestId("keep-in-draft")).toBeDisabled();

  await page.getByTestId("tab-yaml").click();
  const box = page.getByTestId("app-source");
  const source = await box.inputValue();
  expect(source).toContain("kept until you have read them");
  await box.fill(source.replace("kept until you have read them", "changed by hand"));
  await page.getByTestId("keep-in-draft").click();
  await expect(page.getByTestId("keep-in-draft")).toBeDisabled();
  const kept = (await (await page.request.get(`/api/app-drafts/${(await draftOf(page, name)).draftId}`)).json()) as AppDraftView;
  expect(kept).toMatchObject({ version: 2, pipelines: [`${name} · Read feeds`] });
  expect(kept.source).toContain("changed by hand");

  await page.getByTestId("save-draft").click();
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  const appId = new URL(page.url()).pathname.split("/").pop()!;
  const app = (await (await page.request.get(`/api/apps/${appId}`)).json()) as { source: string };
  expect(app.source).toContain("changed by hand");
  const pipelines = (await (await page.request.get("/api/pipelines")).json()) as { name: string }[];
  expect(pipelines.map((p) => p.name)).toContain(`${name} · Read feeds`);
});

test("a draft discarded, asking first: no longer on the Apps page, nothing of it saved", async ({ page }) => {
  const name = unique("Discarded releases");
  await proposed(page, name);
  await page.goto("/apps");
  const card = page.getByTestId("app-draft-card").filter({ hasText: `Draft: ${name}` });

  // Asked first: not discarded when the user says no.
  page.once("dialog", (dialog) => void dialog.dismiss());
  await card.getByTestId("app-draft-discard").click();
  await expect(card).toHaveCount(1);

  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain(`Discard the draft of the new App "${name}"? Nothing of it is saved.`);
    void dialog.accept();
  });
  await card.getByTestId("app-draft-discard").click();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId("app-card").filter({ hasText: name })).toHaveCount(0);
});
