import { ANY_OWNER, createPrismaConnection, dataItems } from "@realentity/storm-db";
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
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
  const row = page
    .getByTestId("data-app")
    .filter({ has: page.getByRole("link", { name: bills, exact: true }) })
    .getByTestId("data-type");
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

// M68-T4, the milestone's exit: a list across two types, one of them another App's (a ref to a use), made in the designer
// without YAML and copied out as CSV
test("a list through a ref to another App's type, made in the designer, copied and downloaded as CSV", async ({ page, context }) => {
  const bills = unique("Bills");
  const payments = unique("Payments");
  const create = async (source: string) => {
    const created = await page.request.post("/api/apps", { data: { source } });
    expect(created.status(), await created.text()).toBe(201);
    return ((await created.json()) as { appId: string }).appId;
  };
  const add = async (appId: string, type: string, values: Record<string, unknown>) => {
    const added = await page.request.post(`/api/apps/${appId}/pages/${type}`, { data: { values } });
    expect(added.status(), await added.text()).toBe(201);
  };
  const billsId = await create(`title: ${bills}
types:
  bill:
    key: bill_key
    titleField: issuer
    mine: true
    fields:
      bill_key: { type: text }
      issuer: { type: text }
      amount: { type: money, currency: currency }
      currency: { type: text }
      due_date: { type: date }
`);
  const paymentsId = await create(`title: ${payments}
types:
  payment:
    key: id
    mine: true
    fields:
      id: { type: text }
      note: { type: text }
      bill: { type: ref, to: bill }
uses:
  bill:
    from: { app: ${acronymOf(bills)}, type: bill }
    fields: [bill_key, issuer, amount, currency, due_date]
`);
  await add(billsId, "bill", { bill_key: "water-11", issuer: "Water Co", amount: 21, currency: "EUR", due_date: "2026-11-25" });
  await add(billsId, "bill", { bill_key: "power-11", issuer: "Power, Inc.", amount: 82.4, currency: "EUR", due_date: "2026-11-20" });
  await add(paymentsId, "payment", { id: "p1", note: "By card", bill: "water-11" });
  await add(paymentsId, "payment", { id: "p2", note: "By transfer", bill: "power-11" });

  // Made in the designer: the bill's issuer and amount beside each payment, by the bill's due date.
  await page.goto(`/apps/${paymentsId}/edit`);
  await page.getByTestId("tab-pages").click();
  const list = page.locator('[data-testid="type-pages"][data-type="payment"]').getByTestId("page-list");
  const columns = list.getByTestId("page-columns");
  await columns.getByTestId("page-columns-add").selectOption({ label: "Bill › Issuer" });
  await columns.getByTestId("page-columns-add").selectOption({ label: "Bill › Amount" });
  await list.getByTestId("page-sort").selectOption({ label: "Bill › Due date" });
  await list.getByTestId("page-sort-order").selectOption("asc");
  // The preview reads them from the App's data already.
  const preview = page.getByTestId("page-preview");
  await expect(preview.getByTestId("entity-row").first()).toContainText("Power, Inc.");
  await expect(preview.getByTestId("entity-row").first()).toContainText("82.40 EUR");
  await page.getByTestId("save-app").click();
  await page.waitForURL(`/apps/${paymentsId}`);

  await page.goto(`/a/${paymentsId}/payment`);
  await expect(page.getByTestId("entity-row").first()).toContainText("82.40 EUR");
  expect(await page.locator("thead th").allTextContents()).toEqual(["Id", "Note", "Bill", "Bill › Issuer", "Bill › Amount", ""]);
  await expect(page.getByTestId("entity-row").last()).toContainText("Water Co");

  const csv = [
    "Id,Note,Bill,Bill › Issuer,Bill › Amount",
    'p2,By transfer,"Power, Inc.","Power, Inc.",82.40 EUR',
    "p1,By card,Water Co,Water Co,21.00 EUR",
    "",
  ].join("\r\n");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByTestId("list-copy-csv").click();
  await expect(page.getByText("Copied 2 as CSV")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(csv);

  // Searched: only what the list shows, downloaded as a file.
  await page.getByLabel("Search").fill("card");
  await page.getByLabel("Search").press("Enter");
  await expect(page.getByTestId("entity-row")).toHaveCount(1);
  const download = page.waitForEvent("download");
  await page.getByTestId("list-download-csv").click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("payment.csv");
  expect(readFileSync(await file.path(), "utf8")).toBe(
    "\uFEFF" +
      csv
        .split("\r\n")
        .filter((line, i) => i !== 1)
        .join("\r\n"),
  );

  // The Data page's list has them too.
  await page.goto(`/data/${paymentsId}/payment`);
  await expect(page.getByTestId("list-copy-csv")).toBeVisible();
  await expect(page.getByTestId("list-download-csv")).toHaveAttribute(
    "href",
    `/api/apps/${paymentsId}/pages/payment?tab=current&format=csv`,
  );
});

// M73-T5: an App's own list of more than a page: Next and Previous, the page in the link, a search back on the first;
// its CSV has every row the list gives, not only the page shown
test("an App's list of 120 items in pages of 50, a search from the first page, and every row of it as CSV", async ({ page, context }) => {
  const name = unique("Notes");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  note:
    key: id
    fields:
      id: { type: text, required: true }
      title: { type: text }
pages:
  - list: note
    columns: [id, title]
    sort: id
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  const id = (n: number) => `n-${String(n).padStart(3, "0")}`;
  const db = createPrismaConnection();
  try {
    const { typeId } = await db.client.appType.findUniqueOrThrow({ where: { appId_acronym: { appId, acronym: "note" } } });
    await dataItems.createMany(
      db.client,
      ANY_OWNER,
      { typeId },
      Array.from({ length: 120 }, (_, i) => ({ key: id(i + 1), value: { id: id(i + 1), title: `Note ${i + 1}` } })),
    );
  } finally {
    await db.close();
  }

  await page.goto(`/a/${appId}/note`);
  const rows = page.getByTestId("entity-row");
  const footer = page.locator(".card-footer", { hasText: " of 120" });
  await expect(footer).toContainText("1–50 of 120");
  await expect(rows).toHaveCount(50);
  await expect(rows.first()).toContainText("n-001");
  await expect(footer.getByRole("button", { name: "Previous" })).toBeDisabled();
  await footer.getByRole("button", { name: "Next" }).click();
  await expect(footer).toContainText("51–100 of 120");
  await expect(page).toHaveURL(/[?&]offset=50\b/);
  await footer.getByRole("button", { name: "Next" }).click();
  await expect(footer).toContainText("101–120 of 120");
  await expect(rows).toHaveCount(20);
  await expect(rows.last()).toContainText("n-120");
  await expect(footer.getByRole("button", { name: "Next" })).toBeDisabled();
  // The link keeps the page.
  await page.reload();
  await expect(rows.first()).toContainText("n-101");
  await footer.getByRole("button", { name: "Previous" }).click();
  await expect(rows.first()).toContainText("n-051");

  // Every row as CSV, from any page.
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByTestId("list-copy-csv").click();
  await expect(page.getByText("Copied 120 as CSV")).toBeVisible();
  const csv = await page.evaluate(() => navigator.clipboard.readText());
  expect(csv.split("\r\n")).toEqual(["Id,Title", ...Array.from({ length: 120 }, (_, i) => `${id(i + 1)},Note ${i + 1}`), ""]);

  // A search starts on its first page: "Note 11" and "Note 110" to "Note 119", one page.
  await page.getByLabel("Search").fill("Note 11");
  await page.getByLabel("Search").press("Enter");
  await expect(rows).toHaveCount(11);
  await expect(page).not.toHaveURL(/offset=/);
  await expect(page.locator(".card-footer", { hasText: " of " })).toHaveCount(0);
  await page.getByTestId("list-copy-csv").click();
  await expect(page.getByText("Copied 11 as CSV")).toBeVisible();
  expect((await page.evaluate(() => navigator.clipboard.readText())).split("\r\n")).toHaveLength(13);
});

// M73-T5: no App keeps data (the api's answer emptied: other tests' Apps are in the database)
test("the Data page with no App keeping data says where to get one", async ({ page }) => {
  await page.route("**/api/data", (route) => route.fulfill({ json: { apps: [] } }));
  await page.goto("/data");
  await expect(page.getByText("No App keeps data yet:")).toBeVisible();
  await expect(page.getByTestId("data-app")).toHaveCount(0);
  await page.getByRole("link", { name: "install or make one" }).click();
  await expect(page).toHaveURL(/\/apps$/);
});
