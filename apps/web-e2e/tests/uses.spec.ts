import { expect, test } from "@playwright/test";
import { acronymOf, unique } from "./support";

// M66-E1 (the choosing half): an App's use of another App's type, filled by the App it names, changed on its page
test("an App's use of another App's type: filled by the App it names, another chosen or cleared on its page", async ({ page }) => {
  const bills = unique("Bills");
  const home = unique("Home bills");
  const bill = (name: string) => `title: ${name}
types:
  bill:
    key: bill_key
    fields:
      bill_key: { type: text }
      issuer: { type: text }
      amount: { type: money }
`;
  const create = async (source: string) => {
    const created = await page.request.post("/api/apps", { data: { source } });
    expect(created.status(), await created.text()).toBe(201);
    return ((await created.json()) as { appId: string }).appId;
  };
  const billsId = await create(bill(bills));
  await create(bill(home));
  const report = await create(`title: ${unique("Report")}
types:
  expense:
    key: id
    fields: { id: { type: text } }
uses:
  bill:
    from: { app: ${acronymOf(bills)}, type: bill }
    fields: [issuer, amount]
    help: Your bills, for the monthly expense report
`);

  await page.goto(`/apps/${report}`);
  const card = page.getByTestId("uses-card");
  await expect(card.getByTestId("use-bill")).toContainText(`as ${acronymOf(bills)} › Bill: issuer, amount`);
  await expect(card.getByTestId("use-bill")).toContainText("Your bills, for the monthly expense report");
  const source = card.getByTestId("use-source-bill");
  // Filled by the App it names, at install.
  await expect(source.locator("option:checked")).toHaveText(`${bills} › Bill`);
  await expect(card.getByTestId("uses-missing")).toHaveCount(0);

  await source.selectOption({ label: `${home} › Bill` });
  await expect(page.getByText("Chosen")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("use-source-bill").locator("option:checked")).toHaveText(`${home} › Bill`);

  await page.getByTestId("use-source-bill").selectOption({ value: "" });
  await expect(page.getByTestId("uses-missing")).toHaveText("1 to choose");

  // The App it came from deleted: to choose again, from another App, a type of another name among them.
  await page.getByTestId("use-source-bill").selectOption({ label: `${bills} › Bill` });
  await expect(page.getByTestId("uses-missing")).toHaveCount(0);
  expect((await page.request.delete(`/api/apps/${billsId}`)).status()).toBe(204);
  const household = unique("Household");
  await create(bill(household).replace("  bill:", "  payment:"));
  await page.reload();
  await expect(page.getByTestId("uses-missing")).toHaveText("1 to choose");
  await page.getByTestId("use-source-bill").selectOption({ label: `${household} › Payment` });
  await expect(page.getByTestId("uses-missing")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("use-source-bill").locator("option:checked")).toHaveText(`${household} › Payment`);

  // An optional use, not chosen: said so, and nothing waits for it.
  const optional = await create(`title: ${unique("Expenses")}
types:
  expense:
    key: id
    fields: { id: { type: text } }
uses:
  bill:
    from: { app: ${acronymOf(unique("No such Bills"))}, type: bill }
    fields: [issuer]
    optional: true
    mine: [issuer]
`);
  await page.goto(`/apps/${optional}`);
  await expect(page.getByTestId("use-optional-bill")).toHaveText("optional");
  // M66-T6: what it may send to, from fields I typed there.
  await expect(page.getByTestId("use-mine-bill")).toHaveText("yours: issuer");
  await expect(page.getByTestId("use-source-bill").locator("option:checked")).toHaveText("None: it works without it");
  await expect(page.getByTestId("uses-missing")).toHaveCount(0);
});

// M66-E1 (the pages' half): a ref to another App's type picks among the chosen App's entities, and is named by them
test("a ref to another App's type: picked among the chosen App's bills on a form, shown by its title", async ({ page }) => {
  const bills = unique("Bills");
  const post = async (url: string, data: unknown) => {
    const created = await page.request.post(url, { data });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()) as { appId: string };
  };
  const { appId: billsId } = await post("/api/apps", {
    source: `title: ${bills}
types:
  bill:
    mine: true
    key: bill_key
    titleField: issuer
    fields:
      bill_key: { type: text }
      issuer: { type: text }
      account: { type: text }
`,
  });
  await post(`/api/apps/${billsId}/pages/bill`, { values: { bill_key: "power-11", issuer: "Power Co", account: "BG00 1111" } });
  await post(`/api/apps/${billsId}/pages/bill`, { values: { bill_key: "water-11", issuer: "Water Co", account: "BG00 2222" } });
  const { appId } = await post("/api/apps", {
    source: `title: ${unique("Expenses")}
types:
  expense:
    mine: true
    key: id
    fields:
      id: { type: text }
      bill: { type: ref, to: bill }
uses:
  bill:
    from: { app: ${acronymOf(bills)}, type: bill }
    fields: [bill_key, issuer]
`,
  });

  await page.goto(`/a/${appId}/expense`);
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  await expect(form.getByTestId("ref-bill").locator("option")).toHaveText(["Choose one…", "Power Co", "Water Co"]);
  await form.getByLabel("Id").fill("e1");
  await form.getByTestId("ref-bill").selectOption({ label: "Water Co" });
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByTestId("entity-fields")).toContainText("Water Co");
  await expect(page.getByTestId("entity-fields")).not.toContainText("BG00");

  await page.goto(`/a/${appId}/expense`);
  await expect(page.getByTestId("entity-row")).toContainText("Water Co");

  // In the designer, a ref points at its own types or at a use.
  await page.goto(`/apps/${appId}/edit`);
  const ref = page.getByTestId("types-tab").getByTestId("field-ref");
  await expect(ref.locator("option")).toHaveText(["points at…", "a Expense", "a Bill (from another App)"]);
  await expect(ref.locator("option:checked")).toHaveText("a Bill (from another App)");
});

// M66-T4: the owner's side: a change others read asks first; deleting it names who reads it; the map draws a use
test("the App others read: Save asks when a change breaks their use; Delete names them; the reader's map draws the use", async ({ page }) => {
  const bills = unique("Bills");
  const create = async (source: string) => {
    const created = await page.request.post("/api/apps", { data: { source } });
    expect(created.status(), await created.text()).toBe(201);
    return ((await created.json()) as { appId: string }).appId;
  };
  const source = `title: ${bills}
types:
  bill:
    key: bill_key
    fields:
      bill_key: { type: text }
      issuer: { type: text }
      amount: { type: money }
`;
  const billsId = await create(source);
  const report = unique("Report");
  const reportId = await create(`title: ${report}
types:
  expense:
    key: id
    fields: { id: { type: text } }
uses:
  bill:
    from: { app: ${acronymOf(bills)}, type: bill }
    fields: [issuer, amount]
`);

  await page.goto(`/apps/${billsId}/edit`);
  await page.getByTestId("tab-yaml").click();
  await page.getByTestId("app-source").fill(source.replace("      amount: { type: money }\n", ""));
  await expect(page.getByTestId("used-by")).toContainText(`${report} reads its bill (issuer, amount): it has no field "amount"`);
  await page.getByTestId("save-app").click();
  await expect(page.getByText("Other Apps read what this changes")).toBeVisible();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(page).toHaveURL(new RegExp(`/apps/${billsId}/edit`));
  await page.getByTestId("save-app").click();
  await page.getByTestId("save-anyway").click();
  await expect(page).toHaveURL(new RegExp(`/apps/${billsId}$`));

  // The reader shows its use needs attention, and draws it on its map.
  await page.goto(`/apps/${reportId}`);
  await expect(page.getByTestId("uses-card")).toContainText('it has no field "amount"');
  await expect(page.locator('[data-testid="map-node"][data-id="use:bill"]')).toContainText(`from ${bills} › bill`);

  await page.goto(`/apps/${billsId}`);
  await page.getByTestId("delete-app").click();
  await expect(page.getByTestId("delete-used-by")).toContainText(`${report} reads its bill (issuer, amount)`);
  await page.getByRole("button", { name: "Delete it anyway" }).click();
  await expect(page).toHaveURL(/\/apps$/);
  await page.goto(`/apps/${reportId}`);
  await expect(page.getByTestId("uses-missing")).toHaveText("1 to choose");
});
