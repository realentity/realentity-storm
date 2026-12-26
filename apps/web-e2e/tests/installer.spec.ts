import { expect, test } from "@playwright/test";
import { acronymOf, unique } from "./support";

// M74-T3: Import says what a file names outside itself, as it binds it: one of yours, by how you see it, or none
test("Import shows what the file names outside itself: another App's pipeline found, one of none not", async ({ page }) => {
  const bills = unique("Bills");
  const pay = `pay_${Date.now().toString(36)}`;
  const billsFile = `title: ${bills}
types:
  bill:
    key: id
    fields:
      id: { type: text, required: true }
---
title: Pay
acronym: ${pay}
app: ${acronymOf(bills)}
steps:
  - id: read
    type: data.read
    with: { type: bill }
`;
  expect((await page.request.post("/api/bundles", { data: { text: billsFile } })).ok()).toBe(true);

  // M77-T3c1: every pipeline is in an App: this one in another of the user's.
  const payments = await page.request.post("/api/apps", { data: { source: `title: ${unique("Payments")}\n` } });
  expect(payments.status(), await payments.text()).toBe(201);
  const paymentsApp = ((await payments.json()) as { acronym: string }).acronym;
  const after = unique("After paying");
  const ghost = `ghost_${Date.now().toString(36)}`;
  await page.goto("/pipelines");
  await page.getByTestId("import-yaml").click();
  await page.getByTestId("import-text").fill(`title: ${after}
app: ${paymentsApp}
trigger: { on: run.finished, pipeline: ${acronymOf(bills)}/${pay} }
steps:
  - id: later
    type: flow.later
    with: { pipeline: ${ghost}, after: 1d }
`);
  const outside = page.getByTestId("import-outside-item");
  await expect(outside).toHaveCount(2);
  await expect(outside.first()).toContainText(`${acronymOf(bills)}/${pay} in ${after}: ${bills} · Pay`);
  await expect(outside.last()).toContainText(`${ghost} in ${after}: none of yours: it starts nothing`);
  await expect(page.getByTestId("import-save")).toBeEnabled();
});
