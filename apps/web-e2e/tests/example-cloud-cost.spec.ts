import { expect, test } from "@playwright/test";
import { installExample, waitForRun } from "./support";

// M84-T7: Cloud cost through the UI: installed from the gallery, a DigitalOcean Account added with a budget of 20 and
// its read-only token (its API is a stand-in, src/test-steps.ts: 40 spent this month, then 48). The first check: the
// month kept with its forecast, over the budget and told; the second: the month updated, nothing told again.
test("Cloud cost: the month's spending and forecast kept; over the budget told once", async ({ page }) => {
  test.setTimeout(120_000);
  const appId = await installExample(page, "cloud-cost");
  const token = await page.request.post("/api/credentials", {
    data: { name: `do-${Date.now().toString(36)}`, kind: "API_KEY", allowedHosts: ["api.digitalocean.com"], secret: "dop_v1_made_up_0123456789" },
  });
  expect(token.status(), await token.text()).toBe(201);
  const added = await page.request.post(`/api/apps/${appId}/pages/account`, {
    data: { values: { name: "Droplets", provider: "digitalocean", budget: 20, currency: "USD", do_token: ((await token.json()) as { credentialId: string }).credentialId } },
  });
  expect(added.status(), await added.text()).toBe(201);

  const checkNow = async () => {
    await page.goto(`/a/${appId}/spend_month`);
    await page.getByRole("button", { name: "Check now" }).click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    return waitForRun(page, page.url().split("/").pop()!, "DONE");
  };
  const told = (run: Awaited<ReturnType<typeof checkNow>>) =>
    run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);

  const first = await checkNow();
  const [month] = (first.steps.find((s) => s.stepKey === "keep")!.input as { items: { id: string; spent: number; forecast: number; budget: number }[] }).items;
  expect(month).toMatchObject({ id: expect.stringMatching(/^Droplets · \d{4}-\d{2}$/), spent: 40, budget: 20 });
  expect(month.forecast).toBeGreaterThanOrEqual(40);
  expect(told(first)).toEqual([expect.stringMatching(/^Cloud cost:\n💸 Droplets: [\d.]+ USD forecast this month, over its budget of 20$/)]);

  const second = await checkNow();
  expect((second.steps.find((s) => s.stepKey === "keep")!.input as { items: { spent: number }[] }).items[0].spent).toBe(48);
  expect(told(second)).toEqual([]);
  await page.goto(`/a/${appId}/spend_month`);
  await expect(page.getByTestId("entity-row")).toHaveCount(1);
  await expect(page.getByTestId("entity-row")).toContainText("48");
});
