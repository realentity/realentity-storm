import { expect, test } from "@playwright/test";
import { acronymOf, unique } from "./support";

// M74-T3: Import says what a file names outside itself, as it binds it: one of yours, by how you see it, or none
test("Import shows what the file names outside itself: another App's pipeline found, one of none not", async ({ page }) => {
  const bills = unique("Bills");
  const pay = `pay_${Date.now().toString(36)}`;
  const billsFile = `title: ${bills}
types:
  Bill:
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
    with: { type: Bill }
`;
  expect((await page.request.post("/api/bundles", { data: { text: billsFile } })).ok()).toBe(true);

  const after = unique("After paying");
  const ghost = `ghost_${Date.now().toString(36)}`;
  await page.goto("/pipelines");
  await page.getByTestId("import-yaml").click();
  await page.getByTestId("import-text").fill(`title: ${after}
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
