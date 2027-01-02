import { expect, test } from "@playwright/test";
import { installExample, pipelineIdOf, runNow, waitForRun } from "./support";

// M84-T6: Errors through the UI: installed from the gallery, its tracker's address and token set on its page, a Project
// added (Sentry's API is a stand-in, src/test-steps.ts: a TypeError whose events go 5, 6, 7, 30, and a second issue from
// the second read on). Each hour's check: the first issue new and told; the second new and told; the TypeError's jump
// told once as growing. The morning's digest of the open ones.
test("Errors: new errors told at once, one growing far faster than usual told once; the morning's digest", async ({ page }) => {
  test.setTimeout(120_000);
  const appId = await installExample(page, "errors");
  // Its token, allowed on sentry.io (the slot names no host: GlitchTip's is another).
  const needs = page.getByTestId("needs-card");
  await needs.getByTestId("need-credential-tracker").selectOption({ label: "Add a new one…" });
  const credential = page.getByTestId("credential-form");
  await credential.getByLabel("Name", { exact: true }).fill(`sentry-${Date.now().toString(36)}`);
  await credential.getByLabel("Allowed hosts", { exact: true }).fill("sentry.io");
  await page.getByTestId("credential-secret").fill("sntrys_made-up-e2e");
  await credential.getByRole("button", { name: "Store" }).click();
  await expect(needs.getByTestId("need-credential-tracker")).toHaveValue(/.+/);
  await needs.getByTestId("need-text-base").fill("https://sentry.io");
  await needs.getByRole("button", { name: /^Save The tracker's address/ }).click();
  await expect(needs.getByTestId("needs-missing")).toHaveCount(0);

  await page.goto(`/a/${appId}/project`);
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  await form.getByLabel("Slug", { exact: true }).fill("shop");
  await form.getByLabel("Organization", { exact: true }).fill("acme");
  await form.getByLabel("Name", { exact: true }).fill("Shop");
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Shop" })).toBeVisible();

  const checkNow = async () => {
    await page.goto(`/a/${appId}/app_error`);
    await page.getByRole("button", { name: "Check now" }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    const run = await waitForRun(page, page.url().split("/").pop()!, "DONE");
    return run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
  };
  expect(await checkNow()).toEqual(["Errors:\n🆕 shop: TypeError: cart is undefined (error)\n  https://errors.example/acme/shop/issues/101/"]);
  expect(await checkNow()).toEqual(["Errors:\n🆕 shop: RangeError: quantity out of range (error)\n  https://errors.example/acme/shop/issues/102/"]);
  expect(await checkNow()).toEqual([]);
  expect(await checkNow()).toEqual(["Errors:\n📈 shop: TypeError: cart is undefined, 30 events\n  https://errors.example/acme/shop/issues/101/"]);

  await page.goto(`/a/${appId}/app_error`);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "TypeError" })).toContainText("30");

  const morning = await waitForRun(page, await runNow(page, await pipelineIdOf(page, appId, "Errors today")), "DONE");
  const digest = morning.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
  expect(digest).toEqual([expect.stringMatching(/^Errors in the last day:\n\n.+/)]);
});
