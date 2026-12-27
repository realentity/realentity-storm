import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView, type AppListView, type AppPreviewView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { saveRow } from "./support/type-ids";

/** Bills, with what a use of them leaves out (the account number). */
const BILLS = `
title: Bills
types:
  bill:
    key: bill_key
    titleField: issuer
    fields:
      bill_key: { type: text }
      issuer: { type: text }
      amount: { type: money, currency: currency }
      currency: { type: text }
      due_date: { type: date }
      account_number: { type: text }
`;

/** My payments, each from one of my accounts (this App's) for one of my bills (another App's). */
const PAYMENTS = (page: string) => `
title: Payments
types:
  account:
    key: id
    mine: true
    titleField: name
    fields:
      id: { type: text }
      name: { type: text }
      bank: { type: text }
      kind: { type: enum, values: [savings, checking] }
  payment:
    key: id
    mine: true
    fields:
      id: { type: text }
      note: { type: text }
      account: { type: ref, to: account }
      bill: { type: ref, to: bill }
uses:
  bill:
    from: { app: bills, type: bill }
    fields: [bill_key, issuer, amount, currency, due_date]
pages:
  - list: payment
${page}
`;

// M68-T3: a list's columns, sort and groups reach one step through a ref, to its own type or to a use
describe("a list through a ref (M68)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const install = async (source: string) => ((await agent.post("/api/apps").send({ source }).expect(201)).body as AppDetailView).appId;
  const list = async (appId: string) => (await agent.get(`/api/apps/${appId}/pages/payment`).expect(200)).body as AppListView;

  /** Two bills (one removed), two accounts and three payments: from each account, one for a bill that isn't there. */
  const install2 = async (page: string): Promise<{ bills: string; payments: string }> => {
    const bills = await install(BILLS);
    const payments = await install(PAYMENTS(page));
    const bill = { bill_key: "", currency: "EUR", account_number: "BG00 1111" };
    await saveRow(db.client, bills, "bill", {
      key: "power-11",
      value: { ...bill, bill_key: "power-11", issuer: "Power Co", amount: 82.4, due_date: "2026-11-20" },
    });
    await saveRow(db.client, bills, "bill", {
      key: "water-11",
      value: { ...bill, bill_key: "water-11", issuer: "Water Co", amount: 21, due_date: "2026-11-25" },
    });
    await saveRow(db.client, bills, "bill", {
      key: "gas-10",
      value: { ...bill, bill_key: "gas-10", issuer: "Gas Co", amount: 40, due_date: "2026-10-01" },
      removedAt: new Date(),
    });
    await saveRow(db.client, payments, "account", {
      key: "a1",
      value: { id: "a1", name: "Everyday", bank: "First Bank", kind: "checking" },
    });
    await saveRow(db.client, payments, "account", {
      key: "a2",
      value: { id: "a2", name: "Rainy day", bank: "Second Bank", kind: "savings" },
    });
    await saveRow(db.client, payments, "payment", { key: "p1", value: { id: "p1", note: "Power", account: "a1", bill: "power-11" } });
    await saveRow(db.client, payments, "payment", { key: "p2", value: { id: "p2", note: "Water", account: "a2", bill: "water-11" } });
    await saveRow(db.client, payments, "payment", { key: "p3", value: { id: "p3", note: "Gas", account: "a1", bill: "gas-10" } });
    return { bills, payments };
  };

  it("shows a field of what a ref points at, a use's formatted as the chosen App's type has it, sorted by one", async () => {
    const { payments } = await install2(
      "    columns: [note, account.bank, bill.issuer, bill.amount, bill.due_date]\n    sort: -bill.due_date",
    );
    const view = await list(payments);
    expect(view.page.columns).toEqual([
      { field: "note", label: "Note", as: "text" },
      { field: "account.bank", label: "Account › Bank", as: "text" },
      { field: "bill.issuer", label: "Bill › Issuer", as: "text" },
      // The use's money with its currency, as the bill has them.
      { field: "bill.amount", label: "Bill › Amount", as: "money", currency: "bill.currency" },
      { field: "bill.due_date", label: "Bill › Due date", as: "date" },
    ]);
    expect(view.page.sort).toEqual({ by: "bill.due_date", desc: true });
    // The latest bill first; a removed bill shows nothing (its payment last).
    expect(view.rows.map((r) => [r.key, r.through])).toEqual([
      [
        "p2",
        {
          "account.bank": "Second Bank",
          "bill.issuer": "Water Co",
          "bill.amount": 21,
          "bill.currency": "EUR",
          "bill.due_date": "2026-11-25",
        },
      ],
      [
        "p1",
        {
          "account.bank": "First Bank",
          "bill.issuer": "Power Co",
          "bill.amount": 82.4,
          "bill.currency": "EUR",
          "bill.due_date": "2026-11-20",
        },
      ],
      ["p3", { "account.bank": "First Bank" }],
    ]);
    // Never what the use doesn't declare.
    expect(JSON.stringify(view)).not.toContain("BG00");
  });

  it("groups by a field through a ref, an enum's in its values' order", async () => {
    const { payments } = await install2("    columns: [note, account.kind]\n    sort: note\n    group: { by: account.kind }");
    const view = await list(payments);
    expect(view.page.group?.by).toEqual({ field: "account.kind", label: "Account › Kind", as: "badge" });
    // savings before checking, as the enum has them (not alphabetically).
    expect(view.groups?.map((g) => [g.value, g.count])).toEqual([
      ["savings", 1],
      ["checking", 2],
    ]);
    expect(view.rows.map((r) => r.key)).toEqual(["p2", "p3", "p1"]);
  });

  it("a use not chosen: its columns as text and empty, the App's own still read (a removed one's not)", async () => {
    const { payments } = await install2("    columns: [note, account.bank, bill.amount]\n    sort: note");
    await agent.put(`/api/apps/${payments}/uses`).send({ bill: null }).expect(200);
    await saveRow(db.client, payments, "account", {
      key: "a3",
      value: { id: "a3", name: "Closed", bank: "Old Bank" },
      removedAt: new Date(),
    });
    await saveRow(db.client, payments, "payment", { key: "p4", value: { id: "p4", note: "Old", account: "a3" } });
    const view = await list(payments);
    expect(view.page.columns.at(-1)).toEqual({ field: "bill.amount", label: "Bill › Amount", as: "text" });
    expect(view.rows.map((r) => [r.key, r.through])).toEqual([
      ["p3", { "account.bank": "First Bank" }],
      ["p4", undefined],
      ["p1", { "account.bank": "First Bank" }],
      ["p2", { "account.bank": "Second Bank" }],
    ]);
  });

  // M68-T4: the list as CSV, from the api
  it("gives the list as CSV: every row its search and filters give, not a page, values as shown, a download", async () => {
    const { payments } = await install2(
      "    columns: [note, account, account.bank, bill.amount, bill.due_date]\n    sort: note\n    filters: [account]",
    );
    const csv = await agent.get(`/api/apps/${payments}/pages/payment?format=csv&limit=1`).expect(200);
    expect(csv.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(csv.headers["content-disposition"]).toBe('attachment; filename="payment.csv"');
    const text = Buffer.isBuffer(csv.body) ? csv.body.toString("utf8") : csv.text;
    expect(text.replace(/^\uFEFF/, "").split("\r\n")).toEqual([
      "Note,Account,Account › Bank,Bill › Amount,Bill › Due date",
      "Gas,Everyday,First Bank,,",
      "Power,Everyday,First Bank,82.40 EUR,2026-11-20",
      "Water,Rainy day,Second Bank,21.00 EUR,2026-11-25",
      "",
    ]);
    const filtered = await agent
      .get(`/api/apps/${payments}/pages/payment?format=csv&filter=${encodeURIComponent('{"account":"a1"}')}&q=pow`)
      .expect(200);
    const lines = (Buffer.isBuffer(filtered.body) ? filtered.body.toString("utf8") : filtered.text).split("\r\n");
    expect(lines.slice(1)).toEqual(["Power,Everyday,First Bank,82.40 EUR,2026-11-20", ""]);
    // Refused as the list is: a filter it doesn't have.
    await agent.get(`/api/apps/${payments}/pages/payment?format=csv&filter=${encodeURIComponent('{"note":"x"}')}`).expect(400);
  });

  it("previews a draft's list with what its columns read through a ref, from the App's data", async () => {
    const { payments } = await install2("    columns: [note]");
    const body = { appId: payments, type: "payment", source: PAYMENTS("    columns: [note, account.bank, bill.amount]\n    sort: note") };
    const preview = (await agent.post("/api/apps/preview").send(body).expect(200)).body as AppPreviewView;
    expect(preview.sample).toBe(false);
    expect(preview.list.page.columns.at(-1)).toMatchObject({ field: "bill.amount", as: "money", currency: "bill.currency" });
    expect(preview.list.rows.map((r) => [r.key, r.through?.["account.bank"], r.through?.["bill.amount"]])).toEqual([
      ["p3", "First Bank", undefined],
      ["p1", "First Bank", 82.4],
      ["p2", "Second Bank", 21],
    ]);
  });
});
