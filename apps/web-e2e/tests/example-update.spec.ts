import { ANY_OWNER, apps, createPrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type AppExampleRecord, type BundleCheckView } from "@realentity/storm-shared";
import { exampleFiles } from "@realentity/storm-shared/example-files";
import { expect, test } from "@playwright/test";
import { acronymOf, unique } from "./support";

// Row 50: an App installed from an example, updated from it on its page once Storm's example is newer
test("an App from an example: a newer example said on its page, what the update changes shown, then updated", async ({ page }) => {
  const papers = exampleFiles().papers;
  const name = unique("Papers");
  // Installed as the gallery's card does: a copy under names of its own, with the example it is.
  const installed = await page.request.post("/api/bundles", {
    data: { text: papers, mode: "copy", acronym: acronymOf(name), example: { id: "papers", needs: [] } },
  });
  expect(installed.status(), await installed.text()).toBe(201);
  const appId = ((await installed.json()) as BundleCheckView).items.find((i) => i.kind === "app")!.id!;

  // Just installed: as the example is, so nothing is said.
  await page.goto(`/apps/${appId}`);
  await expect(page.getByTestId("app-checklist")).toBeVisible();
  await expect(page.getByTestId("example-newer")).toHaveCount(0);
  await expect(page.getByTestId("example-update")).toHaveCount(0);

  // Changed here since (its description), and installed from an older example (another file then).
  const app = (await (await page.request.get(`/api/apps/${appId}`)).json()) as AppDetailView;
  const edited = app.source.replace(/^description: .*$/m, "description: Mine, changed");
  expect(edited).not.toBe(app.source);
  expect((await page.request.put(`/api/apps/${appId}`, { data: { source: edited } })).status()).toBe(200);
  const db = createPrismaConnection();
  try {
    const row = await apps.get(db.client, ANY_OWNER, { kind: "app", id: appId });
    const record = row.example as unknown as AppExampleRecord;
    await apps.update(db.client, ANY_OWNER, { kind: "app", id: appId }, { example: { ...record, fingerprint: "0".repeat(64) } });
  } finally {
    await db.close();
  }

  await page.reload();
  await expect(page.getByTestId("example-newer")).toContainText("A newer Papers example comes with Storm");
  // On that line under the title, not in the header: primary.
  const update = page.getByTestId("example-newer").getByTestId("example-update");
  await expect(update).toHaveClass(/btn-primary/);
  await update.click();
  const check = page.getByTestId("example-update-check");
  // The App is its next version; its pipelines, as the example has them, are left as they are.
  const items = check.getByTestId("import-item");
  await expect(items.first()).toContainText("next version");
  await expect(items.first()).toContainText(app.name);
  await expect(items.filter({ hasText: "the same: left as it is" })).toHaveCount(8);
  await expect(page.getByTestId("example-kept")).toHaveCount(0);
  await page.getByTestId("example-update-save").click();

  await expect(page.getByText(`Updated from the Papers example: ${app.name}`)).toBeVisible();
  await expect(page.getByTestId("example-newer")).toHaveCount(0);
  await expect(page.getByTestId("example-update")).toHaveCount(0);
  // Its description as the example's again (the version history beside it says both changes).
  await expect(page.getByText("Mine, changed", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Receipts, invoices, warranties and contracts, read for you, with their dates", { exact: true })).toBeVisible();
});
