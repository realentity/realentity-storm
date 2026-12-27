import { expect, test, type Page } from "@playwright/test";
import type { AppDraftSummaryView, AppDraftView } from "@realentity/storm-shared";
import { acronymOf, unique } from "./support";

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

test("a proposed App is a draft on the Apps page, gone on with in its chat; its acronym taken meanwhile is refused, saved once free", async ({ page }) => {
  const name = unique("Draft releases");
  const chatUrl = await proposed(page, name);

  await page.goto("/apps");
  const card = page.getByTestId("app-draft-card").filter({ hasText: `Draft: ${name}` });
  await expect(card).toContainText("new App");
  // M74-T2c3: a pipeline is saved under its own title.
  await expect(card).toContainText("Pipelines: Read feeds");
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

  // Meanwhile an App with its acronym is saved (as an import would): it is another App (M72-T10), so Save all is refused,
  // and saves once the acronym is free again (M74-T2c1: a title may repeat; an acronym never).
  const draft = (await (await page.request.get(`/api/app-drafts/${(await draftOf(page, name)).draftId}`)).json()) as AppDraftView;
  await expect(proposal.getByTestId("app-proposal-changes-what")).toHaveText(`Makes a new App "${name}"`);
  const other = await page.request.post("/api/apps", { data: { source: draft.source } });
  expect(other.ok()).toBe(true);
  // M72-T10: the card says by id what it changes: still a new App, not the one that has its name now.
  await page.reload();
  await expect(proposal.getByTestId("app-proposal-changes-what")).toHaveText(`Makes a new App "${name}"`);
  await proposal.getByTestId("save-app-proposal").click();
  await expect(proposal.getByRole("alert")).toContainText(
    `"${acronymOf(name)}" is the acronym of another App of yours ("${name}"): give this one another, or leave it out`,
  );
  await expect(proposal.getByTestId("app-proposal-conflict")).toHaveCount(0);
  const { appId } = (await other.json()) as { appId: string };
  expect((await page.request.post(`/api/apps/${appId}/uninstall`)).ok()).toBe(true);
  await proposal.getByTestId("save-app-proposal").click();
  await expect(proposal).toContainText("Saved");
  await expect(beside.getByTestId("plan-part")).toHaveText([new RegExp(`App\\s*${name}\\s*saved`), /Pipeline\s*Read feeds\s*saved/]);

  await page.goto("/apps");
  await expect(page.getByTestId("app-draft-card").filter({ hasText: `Draft: ${name}` })).toHaveCount(0);
  await expect(page.getByTestId("app-card").filter({ hasText: name })).toHaveCount(1);

  // Proposed again in its chat: it changes the App it saved, by id, linked under its name.
  const saved = ((await (await page.request.get("/api/apps")).json()) as { appId: string; name: string }[]).find((a) => a.name === name)!;
  await page.goto(chatUrl);
  await page.getByTestId("builder-input").fill("Agreed: propose it.");
  await page.getByTestId("builder-send").click();
  const again = page.getByTestId("app-proposal").last();
  await expect(again.getByTestId("app-proposal-changes-what")).toHaveText(`Changes your App "${name}"`);
  await expect(again.getByTestId("app-proposal-changes-what").getByRole("link")).toHaveAttribute("href", `/apps/${saved.appId}`);
  const feed = ((await (await page.request.get("/api/pipelines")).json()) as { pipelineId: string; acronym: string }[]).find((p) => p.acronym === acronymOf(name))!;
  await expect(again.getByTestId("app-proposal-part-changes")).toHaveText('changes your "Read feeds"');
  await expect(again.getByTestId("app-proposal-part-changes").getByRole("link")).toHaveAttribute("href", `/pipelines/${feed.pipelineId}`);

  // M72-T10: written whole under another name, it is that App renamed: the card says so, and Save keeps it, by id.
  await page.getByTestId("builder-input").fill(`Agreed: propose it as ${name} log.`);
  await page.getByTestId("builder-send").click();
  const renamed = page.getByTestId("app-proposal").last();
  await expect(renamed.getByTestId("app-proposal-changes-what")).toHaveText(`Changes your App "${name}", renamed "${name} log"`);
  await expect(renamed.getByTestId("app-proposal-changes-what").getByRole("link")).toHaveAttribute("href", `/apps/${saved.appId}`);
  await expect(renamed.getByTestId("app-proposal-part-changes")).toHaveText('changes your "Read feeds"');
  await renamed.getByTestId("save-app-proposal").click();
  await expect(renamed).toContainText("Saved");
  const apps = (await (await page.request.get("/api/apps")).json()) as { appId: string; name: string }[];
  expect(apps.filter((a) => a.name.startsWith(name)).map((a) => ({ appId: a.appId, name: a.name }))).toEqual([{ appId: saved.appId, name: `${name} log` }]);
});

// M72-T4: Save all asks when another App's use would no longer fit. M72-T10: only a saved App's draft can (a new App's is
// never another saved App, whatever its name): Restore's, saved from the designer.
test("a saved App's draft asks on Save about the other Apps that read what it changes, together with what changed meanwhile", async ({ page }) => {
  const name = unique("Read releases");
  const v1 = `title: ${name}
types:
  release:
    key: title
    fields:
      title: { type: text, required: true }
`;
  const created = await page.request.post("/api/apps", { data: { source: v1 } });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  const saveApp = async (source: string) => {
    const saved = await page.request.put(`/api/apps/${appId}`, { data: { source } });
    expect(saved.status(), await saved.text()).toBe(200);
  };
  await saveApp(`${v1}      size: { type: text }
`);
  const report = unique("Release report");
  const reader = await page.request.post("/api/apps", {
    data: {
      source: `title: ${report}
types:
  line:
    key: id
    fields: { id: { type: text } }
uses:
  release:
    from: { app: ${acronymOf(name)}, type: release }
    fields: [title, size]
`,
    },
  });
  expect(reader.status(), await reader.text()).toBe(201);
  // Back to the first version, as a draft; meanwhile the App is saved again.
  const points = (await (await page.request.get(`/api/apps/${appId}/restore`)).json()) as { points: { savePointId: string }[] };
  const restored = await page.request.post(`/api/apps/${appId}/restore`, { data: { savePointId: points.points.at(-1)!.savePointId } });
  expect(restored.status(), await restored.text()).toBe(201);
  const { draftId } = (await restored.json()) as { draftId: string };
  await saveApp(`${v1}      size: { type: text }
      notes: { type: text }
`);

  await page.goto(`/apps/${appId}/edit?draft=${draftId}`);
  // M73-T5: the check here sees the broken use too, but only the server asks, once, about both.
  await expect(page.getByTestId("used-by")).toContainText(`${report} reads its Release (title, size)`);
  await page.getByTestId("save-draft").click();
  const conflict = page.getByTestId("draft-conflict");
  await expect(conflict).toContainText("changed since this draft began");
  await expect(conflict.getByTestId("used-by-list")).toHaveText(`${report} reads its Release (title, size): it has no field "size"`);
  await conflict.getByRole("button", { name: "Keep them, don't save" }).click();
  await expect(conflict).toHaveCount(0);
  await page.getByTestId("save-draft").click();
  await expect(page.getByText("Other Apps read what this changes")).toHaveCount(0);
  await conflict.getByTestId("save-draft-over-changes").click();
  await page.waitForURL(new RegExp(`/apps/${appId}$`));
  const app = (await (await page.request.get(`/api/apps/${appId}`)).json()) as { definition: { types: { release: { fields: object } } } };
  expect(Object.keys(app.definition.types.release.fields)).toEqual(["title"]);
});

test("a draft opened in the designer: a change made there kept as its version, then saved with its pipelines", async ({ page }) => {
  const name = unique("Designed releases");
  await proposed(page, name);
  await page.goto("/apps");
  await page.getByTestId("app-draft-card").filter({ hasText: `Draft: ${name}` }).getByTestId("app-draft-design").click();
  await page.waitForURL(/\/apps\/new\?draft=[0-9a-f-]{36}$/);
  await expect(page.getByTestId("draft-note")).toContainText(`the draft of the new App "${name}", version 1`);
  await expect(page.getByTestId("draft-note")).toContainText("Save all saves its pipelines too: Read feeds");
  await expect(page.getByTestId("keep-in-draft")).toBeDisabled();

  await page.getByTestId("tab-yaml").click();
  const box = page.getByTestId("app-source");
  const source = await box.inputValue();
  expect(source).toContain("kept until you have read them");
  await box.fill(source.replace("kept until you have read them", "changed by hand"));
  await page.getByTestId("keep-in-draft").click();
  // The button is disabled while the keep is on its way too: the draft is read until its version 2 is there.
  const { draftId } = await draftOf(page, name);
  const draft = async () => (await (await page.request.get(`/api/app-drafts/${draftId}`)).json()) as AppDraftView;
  await expect.poll(async () => (await draft()).version).toBe(2);
  const kept = await draft();
  expect(kept).toMatchObject({ version: 2, pipelines: ["Read feeds"] });
  expect(kept.source).toContain("changed by hand");

  await page.getByTestId("save-draft").click();
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  const appId = new URL(page.url()).pathname.split("/").pop()!;
  const app = (await (await page.request.get(`/api/apps/${appId}`)).json()) as { source: string };
  expect(app.source).toContain("changed by hand");
  const pipelines = (await (await page.request.get("/api/pipelines")).json()) as { name: string; acronym: string }[];
  expect(pipelines.find((p) => p.acronym === acronymOf(name))?.name).toBe("Read feeds");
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
