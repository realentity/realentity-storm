import { expect, test, type Page } from "@playwright/test";
import { acronymOf, createPipeline, startRun, unique } from "./support";

/** Waits for a run to be done. */
async function finished(page: Page, runId: string) {
  await expect.poll(async () => ((await (await page.request.get(`/api/runs/${runId}`)).json()) as { status: string }).status, { timeout: 20_000 }).toBe("DONE");
}

/** An App whose leads a pipeline writes, with two of them: their addresses are data, not the user's. */
async function leadsApp(page: Page) {
  const name = unique("Leads");
  const created = await page.request.post("/api/apps", {
    data: { source: `title: ${name}\ntypes:\n  lead:\n    key: email\n    fields:\n      email: { type: email, required: true }\n      name: { type: text }\npages:\n  - list: lead\n` },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  const collect = await createPipeline(
    page,
    `title: ${unique("Lead collect")}\napp: ${acronymOf(name)}\nsteps:\n  - id: save\n    type: data.save\n    with: { type: lead, items: [{ email: ana@client.example, name: Ana }, { email: bo@client.example, name: Bo }] }\n`,
  );
  await finished(page, (await startRun(page, collect.pipelineId)).runId);
  const writeName = unique("Write to leads");
  const write = await createPipeline(
    page,
    `title: ${writeName}\napp: ${acronymOf(name)}\nsteps:\n  - id: read\n    type: data.read\n    with: { type: lead, sort: email }\n  - id: reply\n    type: test.send\n    forEach: "{{read.items}}"\n    with: { to: "{{item.email}}", body: "Hello {{item.name}}" }\n`,
  );
  return { appId, writeName, write };
}

// M59-T5: an address from an App's data is new at the gate until ticked once, in Storm; then its App knows it
test("an address from the App's data: ticked once at the gate, then known; forgotten on the App's page, asked again", async ({ page }) => {
  const { appId, writeName, write } = await leadsApp(page);
  const first = await startRun(page, write.pipelineId);

  await page.goto("/inbox");
  const batch = page.getByTestId("batch").filter({ hasText: writeName });
  await expect(batch.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
  await expect(batch.getByTestId("batch-item").first()).toContainText("new recipient from a lead");
  // Not ticked, Approve waits; each address is ticked on its own.
  const ticks = batch.getByTestId("batch-from-data-tick");
  await expect(ticks).toHaveCount(2);
  await expect(batch.getByTestId("batch-from-data")).toContainText("Approve ana@client.example (an address from a lead)");
  await expect(batch.getByTestId("batch-approve")).toBeDisabled();
  await ticks.first().check();
  await expect(batch.getByTestId("batch-approve")).toBeDisabled();
  await ticks.nth(1).check();
  await batch.getByTestId("batch-approve").click();
  await expect(batch).toHaveCount(0);

  // Once sent, the App's page lists them; one forgotten, asking first.
  await finished(page, first.runId);
  await page.goto(`/apps/${appId}`);
  const approved = page.getByTestId("approved-targets");
  await expect(approved.getByTestId("approved-target")).toHaveCount(2, { timeout: 20_000 });
  await approved.locator('[data-testid="approved-target"][data-value="bo@client.example"]').getByTestId("forget-approved-target").click();
  await expect(page.getByRole("dialog")).toContainText("The next gate that sends to it asks again");
  await page.getByTestId("forget-approved-target-confirm").click();
  await expect(approved.getByTestId("approved-target")).toHaveCount(1);
  await expect(approved.getByTestId("approved-target")).toHaveAttribute("data-value", "ana@client.example");

  // Again: Ana is known, Bo is asked again.
  await startRun(page, write.pipelineId);
  await page.goto("/inbox");
  await expect(batch.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
  await expect(batch.getByTestId("batch-from-data-tick")).toHaveCount(1);
  await expect(batch.getByTestId("batch-from-data")).toContainText("bo@client.example");

  // On its own page: where each comes from, and Act only once Bo is ticked.
  await batch.getByRole("link", { name: new RegExp(`${writeName} · reply #2`) }).click();
  await expect(page.getByTestId("target-basis")).toHaveText("to · from a lead's data, written by a pipeline: never approved");
  await expect(page.getByTestId("act")).toBeDisabled();
  await page.getByTestId("from-data-tick").check();
  await expect(page.getByTestId("act")).toBeEnabled();
  await page.goBack();
  await batch.getByRole("link", { name: new RegExp(`${writeName} · reply #1`) }).click();
  await expect(page.getByTestId("target-basis")).toHaveText(/^to · from a lead's data, approved /);
  await expect(page.getByTestId("from-data")).toHaveCount(0);
  await expect(page.getByTestId("act")).toBeEnabled();

  // Bo unticked in the batch: Ana alone is approved, no tick asked.
  await page.goto("/inbox");
  await batch.getByLabel("Approve #2").uncheck();
  await expect(batch.getByTestId("batch-from-data")).toHaveCount(0);
  await batch.getByTestId("batch-approve").click();
  await expect(batch).toHaveCount(0);

  // Again: Bo ticked and acted on from its own page, then known to the App.
  const third = await startRun(page, write.pipelineId);
  await page.goto("/inbox");
  await expect(batch.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
  for (const item of [2, 1]) {
    await page.goto("/inbox");
    await page.getByRole("link", { name: new RegExp(`${writeName} · reply #${item}`) }).click();
    if (item === 2) await page.getByTestId("from-data-tick").check();
    await page.getByTestId("act").click();
    await page.getByTestId("act-confirm").click();
    await expect(page.getByTestId("decision")).toContainText("Approved");
  }
  await finished(page, third.runId);
  await page.goto(`/apps/${appId}`);
  await expect(page.getByTestId("approved-target")).toHaveCount(2);
});
