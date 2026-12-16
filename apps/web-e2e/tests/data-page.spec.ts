import { expect, test } from "@playwright/test";
import { acronymOf, createPipeline, unique } from "./support";

// M68-T2: the Data page: every type of every App of mine, and a type's items read-only, opened in its App
test("the Data page lists my types with counts, fields, uses and pipelines; a type's items read-only", async ({ page }) => {
  const bills = unique("Bills");
  const expenses = unique("Expenses");
  const create = async (source: string) => {
    const created = await page.request.post("/api/apps", { data: { source } });
    expect(created.status(), await created.text()).toBe(201);
    return ((await created.json()) as { appId: string }).appId;
  };
  const billsId = await create(`title: ${bills}
types:
  bill:
    key: bill_key
    titleField: issuer
    mine: true
    stages:
      field: status
      initial: open
      states: [open, paid]
      moves:
        - { from: open, to: [paid] }
    fields:
      bill_key: { type: text }
      issuer: { type: text, label: Issuer }
      amount: { type: money, required: true }
      token: { type: text, encrypted: true }
pages:
  - list: bill
    search: [issuer]
    moves: true
`);
  await create(`title: ${expenses}
types:
  expense:
    key: id
    fields: { id: { type: text } }
uses:
  bill:
    from: { app: ${acronymOf(bills)}, type: bill }
    fields: [issuer, amount]
`);
  for (const [key, issuer] of [
    ["power-11", "Power Co"],
    ["water-11", "Water Co"],
  ]) {
    const added = await page.request.post(`/api/apps/${billsId}/pages/bill`, { data: { values: { bill_key: key, issuer, amount: 10 } } });
    expect(added.status(), await added.text()).toBe(201);
  }
  const report = await createPipeline(
    page,
    `title: Report
app: ${acronymOf(expenses)}
trigger: manual
steps:
  - id: bills
    type: data.read
    with: { type: bill }
`,
  );

  await page.goto("/");
  await page.getByRole("link", { name: "Data", exact: true }).click();
  await expect(page).toHaveURL(/\/data$/);
  const row = page.getByTestId("data-app").filter({ has: page.getByRole("link", { name: bills, exact: true }) }).getByTestId("data-type");
  await expect(row.getByTestId("data-count")).toHaveText("2");
  await expect(row.getByTestId("data-field")).toHaveText(["bill_key", "issuer", "amount", "token", "status"]);
  await expect(row.getByTestId("data-field").nth(3)).toHaveAttribute("title", "text, mine, encrypted");
  await expect(row.getByTestId("data-used-by")).toHaveText(expenses);
  await expect(row.getByTestId("data-pipeline")).toHaveText(report.name);
  await expect(row).toContainText("reads (as bill)");

  // The type's page: its fields, and its items as its App lists them, read-only.
  await row.getByRole("link", { name: "Bill", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/data/${billsId}/bill$`));
  await expect(page.getByTestId("data-field-row")).toHaveCount(5);
  await expect(page.getByTestId("data-field-row").nth(2)).toContainText("money");
  await expect(page.getByTestId("data-field-row").nth(2)).toContainText("required, mine");
  await expect(page.getByTestId("entity-row")).toHaveCount(2);
  // Read-only: no add, and no stage moves, which its App's list has.
  await expect(page.getByTestId("add-entity")).toHaveCount(0);
  await expect(page.getByTestId("row-move")).toHaveCount(0);
  await expect(page.getByTestId("entity-row").getByText("Paid", { exact: true })).toHaveCount(0);
  await page.getByLabel("Search").fill("Water");
  await page.getByLabel("Search").press("Enter");
  await expect(page.getByTestId("entity-row")).toHaveCount(1);
  await expect(page).toHaveURL(/q=Water/);
  await expect(page.getByTestId("data-open-in-app")).toHaveAttribute("href", `/a/${billsId}/bill`);
  await expect(page.getByTestId("data-design")).toHaveAttribute("href", `/apps/${billsId}/edit`);

  await page.getByTestId("data-open-in-app").click();
  await expect(page.getByTestId("row-move")).toHaveCount(2);
  await page.goBack();

  // A row opens the item on its App's own page.
  await page.getByTestId("entity-row").getByRole("link", { name: "Water Co" }).click();
  await expect(page).toHaveURL(new RegExp(`/a/${billsId}/bill/water-11$`));
});
