import { expect, test, type Page } from "@playwright/test";
import { acronymOf, unique } from "./support";

const card = (page: Page, id: string) => page.locator(`[data-testid="step-card"][data-step="${id}"]`);
const field = (page: Page, name: string) => page.locator(`[data-testid="mapper-field"][data-field="${name}"]`);
const node = (page: Page, place: string) => page.locator(`[data-testid="mapper-node"][data-place="${place}"]`);

/** An App with a bill type, and a new pipeline in it: a sample's items (data.map), then the mapper onto bill. */
async function billsPipeline(page: Page) {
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
      amount: { type: money, currency: currency }
      currency: { type: text }
      tags: { type: list, of: text, control: chips }
      note: { type: text, mine: true }
pages:
  - list: bill
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  await page.goto("/pipelines/new");
  await page.getByTestId("pipeline-tab-yaml").click();
  await page.getByTestId("pipeline-source").fill(`title: ${unique("Bill reader")}
app: ${acronymOf(name)}
steps:
  - id: shape
    type: data.map
    with:
      from:
        - { id: "b-1", issuer: { legalName: "Power Co" }, total: { amount: 12.5, currency: "EUR" }, labels: [{ name: home }, { name: power }] }
        - { id: "b-2", issuer: { legalName: "Water Co" }, total: { amount: "lots", currency: "EUR" }, labels: [] }
      expression: "$"
  - id: bills
    type: data.mapTo
    with:
      items: "{{shape.items}}"
      type: bill
      fields: { currency: total.currency, bill_key: id }
`);
  await page.getByTestId("pipeline-tab-cards").click();
}

async function yaml(page: Page): Promise<string> {
  await page.getByTestId("pipeline-tab-yaml").click();
  const text = await page.getByTestId("pipeline-source").inputValue();
  await page.getByTestId("pipeline-tab-cards").click();
  return text;
}

// M75-T2: the mapper's page: a field picked, its value clicked in the last try's sample, the items as the type shows them
test("a mapper maps the last try's items by values clicked, and shows them as the type does", async ({ page }) => {
  await billsPipeline(page);
  await expect(card(page, "bills").getByTestId("map-onto-box")).toContainText("2 of 6 fields mapped");
  await card(page, "shape").getByTestId("try-here").click();
  await expect(card(page, "shape").getByTestId("step-output")).toContainText("Power Co", { timeout: 20_000 });

  await card(page, "bills").getByTestId("map-onto").click();
  const mapper = page.getByTestId("mapper");
  await expect(page.getByTestId("mapper-from-tried")).toHaveText("From the last try (2)");
  await expect(page.getByTestId("mapper-item")).toHaveText("Item 1 of 2");
  // A field it can't map says why.
  await expect(field(page, "note")).toContainText("is mine: a pipeline can't write it");
  await expect(field(page, "note").getByRole("textbox")).toHaveCount(0);

  // The first field not mapped is picked: the issuer, then each value clicked goes to the next one.
  await expect(field(page, "issuer")).toHaveClass(/table-active/);
  await node(page, "issuer.legalName").click();
  await expect(page.getByTestId("mapper-path-issuer")).toHaveValue("issuer.legalName");
  await expect(field(page, "amount")).toHaveClass(/table-active/);
  // The next not mapped: the currency is.
  await node(page, "total.amount").click();
  // A list field: every element's value.
  await expect(field(page, "tags")).toHaveClass(/table-active/);
  await node(page, "labels[1].name").click();
  await expect(page.getByTestId("mapper-path-tags")).toHaveValue("labels[].name");
  // What is mapped is marked in the sample.
  await expect(node(page, "issuer.legalName").locator("..")).toContainText("issuer");

  // The preview: the items as bills, each field by its control; the one with an amount that isn't one, left out.
  await expect(page.getByTestId("mapper-count")).toHaveText("1 of 2 items as Bill, 1 left out.");
  const row = page.getByTestId("mapper-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Power Co");
  await expect(row).toContainText("12.50 EUR");
  await expect(row.getByTestId("value-chips")).toHaveText("homepower");
  await expect(page.getByTestId("mapper-invalid")).toContainText("Item 2 (b-2): amount (total.amount)");

  // A path written by hand, and a problem with it said on its field.
  await page.getByTestId("mapper-path-currency").fill("total.currency[]");
  await page.getByTestId("mapper-path-currency").blur();
  await expect(field(page, "currency").getByTestId("mapper-issue")).toContainText("takes every element");
  await page.getByTestId("mapper-path-currency").fill("total.currency");
  await page.getByTestId("mapper-path-currency").blur();
  await expect(field(page, "currency").getByTestId("mapper-issue")).toHaveCount(0);

  // A sample pasted, of another shape: the step would fail.
  await page.getByTestId("mapper-from-pasted").click();
  await page.getByTestId("mapper-sample").fill('[{"uid": 1, "vendor": "x"}]');
  await expect(page.getByTestId("mapper-absent")).toContainText("None of the items has bill_key (id), issuer (issuer.legalName)");
  await page.getByTestId("mapper-sample").fill("{nope");
  await expect(mapper).toContainText("The sample isn't JSON");
  await page.getByTestId("mapper-done").click();
  await expect(mapper).toHaveCount(0);

  // Written into the YAML, in the type's order; the card counts them.
  const text = await yaml(page);
  expect(text).toMatch(/fields:\s+bill_key: id\s+issuer: issuer\.legalName\s+amount: total\.amount\s+currency: total\.currency\s+tags: labels\[\]\.name/);
  await expect(card(page, "bills").getByTestId("map-onto-box")).toContainText("5 of 6 fields mapped");
  // The pasted sample stays while editing, in this browser only.
  await card(page, "bills").getByTestId("map-onto").click();
  await page.getByTestId("mapper-from-pasted").click();
  await expect(page.getByTestId("mapper-sample")).toHaveValue("{nope");
  await page.keyboard.press("Escape");
  expect(await yaml(page)).not.toContain("nope");
});

test("a mapper opens once its step names a type of the App; a field cleared leaves the YAML", async ({ page }) => {
  await billsPipeline(page);
  await card(page, "bills").getByTestId("map-onto").click();
  // No try yet: a sample pasted.
  await expect(page.getByTestId("mapper-from-tried")).toBeDisabled();
  await page.getByTestId("mapper-sample").fill('{"id": "b-9", "who": "Gas Co"}');
  await page.locator('[data-testid="mapper-field"][data-field="issuer"]').click();
  await node(page, "who").click();
  await expect(page.getByTestId("mapper-row")).toContainText("Gas Co");
  await page.getByRole("button", { name: "Don't map issuer" }).click();
  await expect(page.getByTestId("mapper-path-issuer")).toHaveValue("");
  await page.getByTestId("mapper-done").click();
  expect(await yaml(page)).toContain("fields: { bill_key: id, currency: total.currency }");

  // Its type not one of the App's: nothing to map onto yet.
  await card(page, "bills").getByTestId("input-type").fill("nope");
  await card(page, "bills").getByTestId("input-type").blur();
  await expect(card(page, "bills").getByTestId("map-onto")).toBeDisabled();
});

// M75-T5: a mapper the builder proposes is listed on its proposal, field by field, to check before Save all; once
// saved, it opens on the pipeline's editor.
test("a proposed mapper is listed field by field on the proposal, and once saved opens in the editor", async ({ page }) => {
  const name = unique("Mapped releases");
  await page.goto("/builder");
  await page.getByTestId("builder-input").fill(`A new idea to run as ${name}: keep the new releases of the projects I follow, with a mapper.`);
  await page.getByTestId("builder-send").click();
  await expect(page.getByTestId("builder-answer").last()).toContainText("agreed?");
  await page.getByTestId("builder-input").fill("Agreed: propose it.");
  await page.getByTestId("builder-send").click();
  const proposal = page.getByTestId("app-proposal");
  const mapping = proposal.locator('[data-testid="proposed-mapping"][data-step="releases"]');
  await expect(mapping).toContainText("releases: maps onto release");
  await expect(mapping.getByTestId("proposed-mapping-field")).toHaveText([/^id\s*←\s*id$/, /^title\s*←\s*title$/, /^url\s*←\s*link\.href$/]);
  // Not saved yet: nothing to open.
  await expect(mapping.getByTestId("proposed-mapping-open")).toHaveCount(0);

  await proposal.getByTestId("save-app-proposal").click();
  await expect(proposal).toContainText("Saved");
  await mapping.getByTestId("proposed-mapping-open").click();
  await page.waitForURL(/\/pipelines\/[0-9a-f-]{36}\/edit\?map=releases$/);
  await expect(page.getByTestId("mapper")).toBeVisible();
  await expect(page.getByTestId("mapper-path-url")).toHaveValue("link.href");
  await expect(page.getByTestId("mapper-path-title")).toHaveValue("title");
});

// M75-T5: a pipeline proposed alone lists its mapper too, in its type's order; once saved, it opens in the editor.
test("a pipeline proposal lists its mapper field by field in its type's order, and once saved opens it in the editor", async ({ page }) => {
  const app = unique("Posts");
  const created = await page.request.post("/api/apps", {
    data: { source: `title: ${app}\ntypes:\n  post:\n    key: url\n    fields:\n      title: { type: text }\n      url: { type: url, required: true }\npages:\n  - list: post\n` },
  });
  expect(created.status(), await created.text()).toBe(201);
  await page.goto("/builder");
  await page.getByTestId("builder-input").fill(`A lone pipeline as ${unique("Kept posts")}: keep the recruiters' posts, with a mapper.`);
  await page.getByTestId("builder-send").click();
  await expect(page.getByTestId("builder-answer").last()).toContainText("agreed?");
  await page.getByTestId("builder-input").fill(`Agreed: build it in ${acronymOf(app)}.`);
  await page.getByTestId("builder-send").click();

  const proposal = page.getByTestId("builder-proposal");
  const mapping = proposal.locator('[data-testid="proposed-mapping"][data-step="posts"]');
  await expect(mapping).toContainText("posts: maps onto post");
  // In the type's order (title, then url), which the stored definition doesn't keep.
  await expect(mapping.getByTestId("proposed-mapping-field")).toHaveText([/^title\s*←\s*title$/, /^url\s*←\s*link$/]);
  await expect(mapping.getByTestId("proposed-mapping-open")).toHaveCount(0);
  await proposal.getByTestId("builder-save").click();
  await expect(proposal).toContainText("saved as v1");
  await mapping.getByTestId("proposed-mapping-open").click();
  await page.waitForURL(/\/pipelines\/[0-9a-f-]{36}\/edit\?map=posts$/);
  await expect(page.getByTestId("mapper-path-url")).toHaveValue("link");
});
