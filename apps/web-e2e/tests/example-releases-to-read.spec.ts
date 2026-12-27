import { expect, test } from "@playwright/test";
import { installExample, waitForRun } from "./support";

// M73-T6: Releases to read through the UI, what the starter's own test (examples.spec.ts) leaves: Check now from its
// list (the feeds are a stand-in, src/test-steps.ts), one release read and one skipped, filtered by its stage, opened
// for its page, a read one moved back; Check now again keeping the stages given.
test("Releases to read: read and skipped on the list, filtered by stage, opened, a mistake undone; checked again, the stages kept", async ({
  page,
}) => {
  const appId = await installExample(page, "releases-to-read");
  const rows = page.getByTestId("entity-row");
  const check = async () => {
    await page.goto(`/a/${appId}/release`);
    await page.getByRole("button", { name: "Check now" }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    await waitForRun(page, page.url().split("/").pop()!, "DONE");
    await page.goto(`/a/${appId}/release`);
  };

  // The newest first, both new; one read, one skipped.
  await check();
  await expect(rows).toHaveText([/^v1\.0\.0.*New/, /^v2\.0\.0.*New/]);
  const v1 = rows.filter({ hasText: "v1.0.0" });
  const v2 = rows.filter({ hasText: "v2.0.0" });
  await v1.getByRole("button", { name: "Read", exact: true }).click();
  await expect(v1.getByRole("cell", { name: "Read", exact: true })).toHaveCount(1);
  await v2.getByRole("button", { name: "Skipped", exact: true }).click();
  await expect(v2.getByRole("cell", { name: "Skipped", exact: true })).toHaveCount(1);

  // Filtered by its stage.
  await page.getByRole("combobox", { name: "Status" }).selectOption({ label: "Status: Skipped" });
  await expect(rows).toHaveText([/^v2\.0\.0/]);
  await page.goto(`/a/${appId}/release`);

  // Its page: its release's and its project's addresses.
  await v1.getByRole("link", { name: "v1.0.0", exact: true }).click();
  const fields = page.getByTestId("entity-fields");
  await expect(fields.locator('a[href="https://github.com/nodejs/node/releases/tag/v1.0.0"]')).toBeVisible();
  await expect(fields.locator('a[href="https://github.com/nodejs/node/releases.atom"]')).toBeVisible();

  // Read by mistake: back to new.
  await page.goto(`/a/${appId}/release`);
  await v1.getByRole("button", { name: "New", exact: true }).click();
  await expect(v1.getByRole("cell", { name: "New", exact: true })).toHaveCount(1);

  // Checked again: seen before, each keeps the stage it was given.
  await check();
  await expect(rows).toHaveCount(2);
  await expect(v1.getByRole("cell", { name: "New", exact: true })).toHaveCount(1);
  await expect(v2.getByRole("cell", { name: "Skipped", exact: true })).toHaveCount(1);
});
