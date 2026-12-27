import { exampleYaml } from "@realentity/storm-shared/example-files";
import { expect, test } from "@playwright/test";
import { addCredentialForNeed, installExample, openGate, pipelineIdOf, type runOf, waitForRun } from "./support";

// M73-T6: Releases through the UI: installed from the gallery, its stack's feeds read and summarized from its list's
// button, a release's upgrade notes from its page, and the watch failing proposing a GitHub issue. The feeds, the model
// (src/test-llm.ts), GitHub and Telegram are stand-ins.
test("Releases: new releases summarized once, a release's upgrade notes, and the watch failing proposing an issue", async ({ page }) => {
  const appId = await installExample(page, "releases");
  const told = (run: Awaited<ReturnType<typeof runOf>>) =>
    run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
  const pressed = async (button: string) => {
    await page.getByRole("button", { name: button }).click();
    const asked = page.getByRole("dialog");
    if (await asked.isVisible().catch(() => false)) await asked.getByRole("button", { name: button }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    return page.url().split("/").pop()!;
  };

  // Check now: the new releases, summarized in one message.
  await page.goto(`/a/${appId}/release`);
  const first = await waitForRun(page, await pressed("Check now"), "DONE");
  expect(told(first)).toEqual([expect.stringMatching(/^New releases on your server's stack:\nv\d\.0\.0\nv\d\.0\.0$/)]);
  await page.goto(`/a/${appId}/release`);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("v1.0.0");

  // Again: nothing new, nothing told.
  const quiet = await waitForRun(page, await pressed("Check now"), "DONE");
  expect(told(quiet)).toEqual([]);

  // A release's upgrade notes, from its page, asked first.
  await page.goto(`/a/${appId}/release`);
  await rows.first().getByRole("link", { name: "v1.0.0", exact: true }).click();
  const release = page.url();
  const notes = await waitForRun(page, await pressed("Upgrade notes"), "DONE");
  expect(told(notes)).toEqual(["v1.0.0\nv1.0.0"]);
  // Marked upgraded on its form.
  await page.goto(release);
  const form = page.getByTestId("entity-form");
  await form.getByLabel("Upgraded").selectOption({ label: "Yes" });
  await form.getByRole("button", { name: "Save" }).click();
  await page.goto(`/a/${appId}/release`);
  await page.getByRole("combobox", { name: "Upgraded" }).selectOption({ label: "Upgraded: Yes" });
  await expect(rows).toHaveCount(1);

  // Failed run issue: its GitHub token and repository on its page, switched on.
  const issue = await pipelineIdOf(page, appId, "Failed run issue");
  await page.goto(`/pipelines/${issue}`);
  await addCredentialForNeed(page, "github", "github_pat_made_up_0123456789");
  const needs = page.getByTestId("needs-card");
  await needs.getByTestId("need-text-repository").fill("acme/infra");
  await needs.getByRole("button", { name: "Save Repository (owner/name)" }).click();
  await expect(needs.getByTestId("needs-missing")).toHaveCount(0);
  await page.getByTestId("enable-pipeline").click();
  await expect(page.getByTestId("enable-pipeline")).toBeChecked();
  try {
    // The watch's first feed mistyped in a new version: it fails, and an issue waits for approval.
    const watch = await pipelineIdOf(page, appId, "Watch");
    const { acronym } = (await (await page.request.get(`/api/apps/${appId}`)).json()) as { acronym: string };
    const source = exampleYaml("release_watch.yaml")
      .replace(/^app: releases$/m, `app: ${acronym}`)
      .replace("https://github.com/nodejs/node/releases.atom", "https://github.com/nodejs/node/releases-typo.atom");
    const saved = await page.request.post(`/api/pipelines/${watch}/versions`, { data: { source } });
    expect(saved.status(), await saved.text()).toBe(201);
    await page.goto(`/a/${appId}/release`);
    const failed = await waitForRun(page, await pressed("Check now"), "FAILED");
    expect(failed.summary).toContain("404 Not Found");
    await openGate(page, "Failed run issue", "issue");
    await expect(page.getByTestId("payload")).toContainText("https://api.github.com/repos/acme/infra/issues");
    await expect(page.getByTestId("payload")).toContainText("Storm: Watch failed");
    await page.getByTestId("act").click();
    await page.getByTestId("act-confirm").click();
    await expect(page.getByTestId("decision")).toContainText("Approved");
  } finally {
    await page.request.patch(`/api/pipelines/${issue}`, { data: { enabled: false } });
  }
});
