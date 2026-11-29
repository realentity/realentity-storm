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

  await page.goto("/apps");
  await expect(page.getByTestId("app-draft-card").filter({ hasText: `Draft: ${name}` })).toHaveCount(0);
  await expect(page.getByTestId("app-card").filter({ hasText: name })).toHaveCount(1);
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
