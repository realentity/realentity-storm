import { expect, test } from "@playwright/test";
import { acronymOf, createPipeline, startRun, unique } from "./support";

// M75-T3: a failed read says which kind of thing went wrong, on its step; a run says the items its mapper left out
test("a failed read shows its kind on its step", async ({ page }) => {
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Unreachable")}
policy: { allowedDomains: [nowhere.invalid] }
steps:
  - id: fetch
    type: http.fetch
    with: { url: "https://nowhere.invalid/bills?apikey=made-up-key-123" }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await page.goto(`/runs/${run.runId}`);
  const row = page.getByTestId("timeline").locator("tr", { hasText: "http.fetch" });
  await expect(row.getByTestId("failure-kind")).toHaveText("Can't reach it", { timeout: 20_000 });
  await row.click();
  await expect(page.getByTestId("step-error")).toContainText("Error: can't reach it");
  await expect(page.getByTestId("step-error")).toContainText("nowhere.invalid");
  await expect(page.getByTestId("step-error")).not.toContainText("made-up-key-123");
});

test("a run says how many items its mapper left out, and where they are listed", async ({ page }) => {
  const name = unique("Bills");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  bill:
    key: bill_key
    fields:
      bill_key: { type: text, required: true }
      issuer: { type: text, required: true }
pages:
  - list: bill
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Bill reader")}
app: ${acronymOf(name)}
steps:
  - id: shape
    type: data.map
    with:
      from: [{ id: "b-1", who: "Power Co" }, { id: "b-2" }, { id: "b-3" }]
      expression: "$"
  - id: bills
    type: data.mapTo
    with: { items: "{{shape.items}}", type: bill, fields: { bill_key: id, issuer: who } }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await page.goto(`/runs/${run.runId}`);
  await expect(page.getByTestId("run-left-out")).toContainText("2 items were left out: items can't be made of it", { timeout: 20_000 });
  await expect(page.getByTestId("run-left-out")).toContainText("its data.mapTo step's invalid");
});
