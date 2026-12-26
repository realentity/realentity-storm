import { expect, test } from "@playwright/test";
import { installExample, openProposal, waitForRun } from "./support";

// M73-T6: Announcements through the UI: installed from the gallery, a project and the two accounts added, Check now
// drafting a Mastodon and a Bluesky post for each new release (the model is a stand-in, src/test-llm.ts; the feeds,
// Mastodon and Bluesky too, src/test-steps.ts), one post edited at its gate, all posted, the links kept.
test("Announcements: each new release drafted for Mastodon and Bluesky, one post edited at its gate, all posted, their links kept", async ({
  page,
}) => {
  const appId = await installExample(page, "announcements");
  const add = async (type: string, values: Record<string, string>) => {
    await page.goto(`/a/${appId}/${type}`);
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    for (const [label, value] of Object.entries(values)) await form.getByLabel(label, { exact: true }).fill(value);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByTestId("entity-fields").first()).toBeVisible();
  };
  await add("project", { Repository: "acme/tool", Hashtags: "#opensource" });
  await add("account", {
    Name: "@me@mastodon.example",
    "Post to": "https://mastodon.example/api/v1/statuses",
    "Access token": "made-up-mastodon-token",
  });
  await add("bluesky", { Handle: "me.bsky.social", "App password": "made-up-app-password" });

  // Check now: the feed's two releases of the last days, each drafted twice.
  await page.goto(`/a/${appId}/release`);
  await page.getByRole("button", { name: "Check now" }).click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  const runId = page.url().split("/").pop()!;
  await waitForRun(page, runId, "WAITING_FOR_USER");
  await page.goto(`/a/${appId}/release`);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("acme/tool v1.0.0");
  await expect(rows.first().getByRole("cell", { name: "Drafted", exact: true })).toHaveCount(1);
  await rows.first().getByRole("link", { name: "acme/tool v1.0.0" }).click();
  const fields = page.getByTestId("entity-fields").first();
  // The Mastodon post with its link and hashtags; the Bluesky one without the link (a card shows it).
  await expect(fields).toContainText("acme/tool v1.0.0: Release 1 https://github.com/acme/tool/releases/tag/v1.0.0 #opensource");
  await expect(fields).toContainText(/acme\/tool v1\.0\.0: Release 1 #opensource/);

  // Mastodon's posts at their gate: the first edited, the second as drafted.
  await openProposal(page, "Announce", "post", 1);
  await expect(page.getByTestId("payload")).toContainText("acme/tool v1.0.0: Release 1");
  await expect(page.getByTestId("targets")).toContainText("mastodon.example");
  await page.getByTestId("edit-payload").click();
  // The account's token goes with it, never shown.
  await expect(page.getByLabel("headers (JSON)")).toHaveValue(/^\{\s*"Authorization": "Bearer \*\*\*"\s*\}$/);
  await page
    .getByLabel("body (JSON)")
    .fill(JSON.stringify({ status: "acme/tool 1.0 is out, with the new export. #opensource", visibility: "public" }));
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved");
  await openProposal(page, "Announce", "post", 2);
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved");

  // Then Bluesky's, approved together in the Inbox.
  await page.goto("/inbox");
  const batch = page.getByTestId("batch").filter({ hasText: "skeetPost" });
  await expect(batch.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
  await batch.getByTestId("batch-approve").click();
  const run = await waitForRun(page, runId, "DONE");
  const sent = run.steps.find((s) => s.stepKey === "post" && s.itemIndex === 0)!.input as { body: { status: string } };
  expect(sent.body.status).toBe("acme/tool 1.0 is out, with the new export. #opensource");

  // Posted: each with its Mastodon and its Bluesky link.
  await page.goto(`/a/${appId}/release`);
  await expect(rows.getByRole("cell", { name: "Posted", exact: true })).toHaveCount(2);
  await rows.first().getByRole("link", { name: "acme/tool v1.0.0" }).click();
  await expect(fields.getByRole("link", { name: "mastodon.example/@me/1" })).toHaveAttribute("href", "https://mastodon.example/@me/1");
  await expect(fields.getByRole("link", { name: "bsky.app/profile/me.bsky.social/post/3kmadeup" })).toHaveAttribute(
    "href",
    "https://bsky.app/profile/me.bsky.social/post/3kmadeup",
  );
});
