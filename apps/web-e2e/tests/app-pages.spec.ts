import { expect, test } from "@playwright/test";
import { acronymOf, createPipeline, startRun, unique, openAppPage } from "./support";

// M31-E1, S1: an App's list opened from its tile on Home, filtered and grouped with totals, an entity's page; values only as text
test("an App opens from Home on its list, which filters and groups its entities and opens an entity's page", async ({ page }) => {
  const name = unique("Bills");
  const label = `To pay ${name.split(" ")[1]}`;
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
icon: receipt
types:
  bill:
    key: id
    titleField: payee
    fields:
      id: { type: text, required: true }
      payee: { type: text, required: true }
      amount: { type: money, currency: currency }
      currency: { type: text }
      due: { type: date }
      status: { type: enum, values: [due, paid] }
      link: { type: text }
      site: { type: url }
pages:
  - list: bill
    menu: { label: "${label}" }
    columns: [payee, amount, due, status, link]
    sort: due
    group: { by: status, totals: [amount] }
  - view: bill
    sections:
      - { title: Payment, fields: [amount, due, status] }
      - { title: From, fields: [payee, link, site] }
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);

  const pipeline = await createPipeline(
    page,
    `title: ${unique("Bill reader")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with:
      type: bill
      items:
        - { id: e1, payee: Electricity, amount: 120.5, currency: BGN, due: "2026-11-10", status: due, link: "javascript:alert(1)", site: "https://power.example.org/bill" }
        - { id: w1, payee: Water, amount: 30, currency: BGN, due: "2026-11-20", status: paid }
        - { id: g1, payee: Gas, amount: 45, currency: BGN, due: "2026-11-05", status: due }
`,
  );
  await startRun(page, pipeline.pipelineId);

  await openAppPage(page, label);
  // Inside the App: where you are, its name, its pages as tabs, and the way to manage it.
  await expect(page.getByTestId("breadcrumb")).toHaveText(new RegExp(`Home.*${name}.*${label}`));
  // The browser's tab says which App it is.
  await expect(page).toHaveTitle(name);
  await expect(page.getByTestId("app-name")).toHaveText(name);
  await expect(page.getByTestId("app-manage")).toHaveAttribute("href", /^\/apps\/[0-9a-f-]{36}$/);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(3, { timeout: 20_000 });
  const groups = page.getByTestId("entity-group");
  await expect(groups).toHaveCount(2);
  await expect(groups.nth(0)).toContainText("due");
  await expect(groups.nth(0)).toContainText("165.50 BGN");
  await expect(rows.nth(0)).toContainText("Gas");
  await expect(rows.nth(1)).toContainText("120.50 BGN");
  // S1: a javascript: address is text, never a link.
  await expect(rows.nth(1)).toContainText("javascript:alert(1)");
  await expect(page.locator('a[href^="javascript"]')).toHaveCount(0);

  await page.getByTestId("filter-status").selectOption("paid");
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Water");
  await page.getByTestId("filter-status").selectOption("");
  await page.getByLabel("Search").fill("elec");
  await page.getByLabel("Search").press("Enter");
  await expect(rows).toHaveCount(1);

  await rows.nth(0).getByRole("link", { name: "Electricity" }).click();
  await expect(page.getByRole("heading", { name: "Electricity" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Payment" })).toBeVisible();
  // The entity's page: its list's tab stays the current one, and the breadcrumb goes back to the list.
  await expect(page.getByTestId("app-tab").filter({ hasText: label })).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("breadcrumb")).toHaveText(new RegExp(`${label}.*Electricity`));
  await expect(page).toHaveTitle(name);
  await expect(page.getByTestId("entity-fields").nth(1)).toContainText("javascript:alert(1)");
  await expect(page.getByTestId("entity-link")).toHaveAttribute("href", "https://power.example.org/bill");
  await expect(page.getByTestId("entity-link")).toHaveAttribute("rel", "noopener noreferrer");
  // Back to the list: the breadcrumb's last link.
  await page.getByTestId("breadcrumb").getByRole("link").last().click();
  await expect(page).toHaveURL(/\/a\/[0-9a-f-]{36}\/bill$/);
  await expect(page.getByTestId("entity-row").first()).toBeVisible();
  // Out of the App: Storm again.
  await page.goto("/");
  await expect(page).toHaveTitle("Storm");
});

// A page named as its App (Memos' Memos) is named by its kind in the breadcrumb: Home › Memos › List
test("an App whose list is named as the App: Home › App › List, its entity's page Home › App › List › entity", async ({ page }) => {
  const name = unique("Notes");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  note:
    key: text
    titleField: text
    fields:
      text: { type: text, required: true }
pages:
  - list: note
    menu: { label: "${name}" }
    columns: [text]
    add: true
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  await openAppPage(page, name);
  const crumbs = page.getByTestId("breadcrumb").getByRole("listitem");
  await expect(crumbs).toHaveText(["Home", name, "List"]);
  await expect(crumbs.last()).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveTitle(name);

  // A note's page: its List step leads back to the list.
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  await form.getByLabel("Text").fill("Milk");
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Milk" })).toBeVisible();
  await expect(crumbs).toHaveText(["Home", name, "List", "Milk"]);
  await expect(page).toHaveTitle(name);
  await crumbs.nth(2).getByRole("link", { name: "List" }).click();
  await expect(page).toHaveURL(/\/a\/[0-9a-f-]{36}\/note$/);
});
