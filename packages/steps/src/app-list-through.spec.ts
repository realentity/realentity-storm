import {
  AppDefinitionSchema,
  DataTypeSchema,
  fieldOf,
  listPageOf,
  throughFields,
  throughPaths,
  type ViewRow,
} from "@realentity/storm-shared";

const types = {
  account: {
    key: "id",
    mine: true,
    titleField: "name",
    fields: {
      id: { type: "text" },
      name: { type: "text" },
      opened: { type: "date" },
      balance: { type: "money", currency: "currency" },
      currency: { type: "text" },
      pin: { type: "text", encrypted: true },
      login: { type: "credential", for: "api.example.com" },
      statement: { type: "file" },
      bank: { type: "ref", to: "bank" },
    },
  },
  bank: { key: "id", fields: { id: { type: "text" }, name: { type: "text" } } },
  payment: {
    key: "id",
    fields: {
      id: { type: "text" },
      note: { type: "text" },
      amount: { type: "number" },
      account: { type: "ref", to: "account" },
      accounts: { type: "list", of: "ref", to: "account" },
      bill: { type: "ref", to: "bill" },
    },
  },
};
const uses = { bill: { from: { app: "bills", type: "bill" }, fields: ["bill_key", "issuer", "due_date", "meta.ref"] } };

const parse = (page: Record<string, unknown>) =>
  AppDefinitionSchema.safeParse({ title: "Payments", types, uses, pages: [{ list: "payment", ...page }] });
const issues = (page: Record<string, unknown>) => {
  const result = parse(page);
  return result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};
const app = (page: Record<string, unknown>) =>
  AppDefinitionSchema.parse({ title: "Payments", types, uses, pages: [{ list: "payment", ...page }] });

// M68-T3: a list's columns, sort and groups through a ref, one step
describe("a list through a ref (M68)", () => {
  it("takes a field of the type a ref points at, or a declared one of a use, as a column, the sort and the groups", () => {
    expect(
      issues({
        columns: ["note", "account.name", { field: "account.opened", label: "Opened", due: { days: 3 } }, "bill.issuer"],
        sort: "-bill.due_date",
        group: { by: "account.opened", period: "month", totals: ["amount"] },
      }),
    ).toEqual([]);
    expect(issues({ group: { by: "bill.due_date", period: "year" } })).toEqual([]);
  });

  it("refuses what isn't there, isn't shown, or goes further than one ref", () => {
    expect(
      issues({
        columns: [
          "account.nope",
          "account.pin",
          "account.login",
          "account.statement",
          "account.bank",
          "account.bank.name",
          "accounts.name",
          "bill.account_number",
        ],
        sort: "note.length",
      }),
    ).toEqual([
      'pages.0.columns.0: account has no field "nope"',
      "pages.0.columns.1: account.pin is encrypted: it can't be a column",
      "pages.0.columns.2: account.login is a credential: it can't be shown through a ref",
      "pages.0.columns.3: account.statement is a file: it can't be shown through a ref",
      "pages.0.columns.4: account.bank is a ref: it can't be shown through a ref",
      'pages.0.columns.5: "account.bank.name" goes through more than one ref: a list reaches through one',
      "pages.0.columns.6: payment.accounts is a list of refs: a list reaches through a single ref",
      'pages.0.columns.7: bill is a use: "account_number" isn\'t one of its fields (bill_key, issuer, due_date, meta.ref)',
      'pages.0.sort: payment has no field "note.length"',
    ]);
  });

  it("refuses a field through a ref of the wrong kind, and filters, search and totals through one", () => {
    expect(
      issues({
        columns: [{ field: "account.name", due: { days: 3 } }],
        filters: ["account.name"],
        search: ["account.name"],
        group: { by: "account.name", period: "month", totals: ["account.balance"] },
      }),
    ).toEqual([
      'pages.0.columns.0: a due badge is on a date field: "account.name" is text',
      'pages.0.filters.0: payment has no field "account.name"',
      'pages.0.search.0: payment has no field "account.name"',
      'pages.0.group.period: a period groups a date field: "account.name" is text',
      'pages.0.group.totals.0: payment has no field "account.balance"',
    ]);
    expect(issues({ group: { by: "account.pin" } })).toEqual(["pages.0.group.by: account.pin is encrypted: it can't be grouped by"]);
    // A ref to no type: said on the ref only.
    const ghost = AppDefinitionSchema.safeParse({
      title: "Payments",
      types: { payment: { key: "id", fields: { id: { type: "text" }, payee: { type: "ref", to: "payee" } } } },
      pages: [{ list: "payment", columns: ["id", "payee.name"] }],
    });
    expect(ghost.success ? [] : ghost.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`)).toEqual([
      'types.payment.fields.payee.to: there is no type "payee" (types: payment)',
    ]);
    // The type's own fields as before.
    expect(issues({ columns: [{ field: "note", due: { days: 3 } }], group: { by: "note", period: "month" } })).toEqual([
      'pages.0.columns.0: a due badge is on a date field: "note" is text',
      'pages.0.group.period: a period groups a date field: "note" is text',
    ]);
  });

  it("resolves a column through a ref as the field it reaches, named by both; a use's as text until its type is given", () => {
    const definition = app({
      columns: ["note", "account.balance", { field: "account.name", label: "From" }, "bill.issuer", "bill.due_date"],
      sort: "bill.bill_key",
      group: { by: "account.opened" },
    });
    const page = listPageOf(definition, "payment");
    expect(page.columns).toEqual([
      { field: "note", label: "Note", as: "text" },
      { field: "account.balance", label: "Account › Balance", as: "money", currency: "account.currency" },
      { field: "account.name", label: "From", as: "text" },
      { field: "bill.issuer", label: "Bill › Issuer", as: "text" },
      { field: "bill.due_date", label: "Bill › Due date", as: "text" },
    ]);
    expect(page.group?.by).toEqual({ field: "account.opened", label: "Account › Opened", as: "date" });
    expect(throughPaths(definition, "payment", page)).toEqual([
      "account.balance",
      "account.currency",
      "account.name",
      "bill.issuer",
      "bill.due_date",
      "bill.bill_key",
      "account.opened",
    ]);

    const bill = DataTypeSchema.parse({
      key: "bill_key",
      fields: { bill_key: { type: "text" }, issuer: { type: "text", label: "Paid to" }, due_date: { type: "date" } },
    });
    expect(listPageOf(definition, "payment", { bill }).columns.slice(3)).toEqual([
      { field: "bill.issuer", label: "Bill › Paid to", as: "text" },
      { field: "bill.due_date", label: "Bill › Due date", as: "date" },
    ]);
  });

  // M68-T4: the designer's column picker
  it("offers what a list may show through each ref: the target's fields but those refused, a use's declared ones", () => {
    const offered = throughFields(app({}), "payment");
    expect(offered).toEqual([
      { field: "account.id", label: "Account › Id", kind: "text" },
      { field: "account.name", label: "Account › Name", kind: "text" },
      { field: "account.opened", label: "Account › Opened", kind: "date" },
      { field: "account.balance", label: "Account › Balance", kind: "money" },
      { field: "account.currency", label: "Account › Currency", kind: "text" },
      { field: "bill.bill_key", label: "Bill › Bill key" },
      { field: "bill.issuer", label: "Bill › Issuer" },
      { field: "bill.due_date", label: "Bill › Due date" },
    ]);
    // Each one the check takes.
    expect(issues({ columns: offered.slice(0, 8).map((o) => o.field) })).toEqual([]);
  });

  it("reads a value through a ref from the row's `through`, before its own value", () => {
    const row: ViewRow = {
      key: "p1",
      value: { account: "a1", note: { length: 3 } },
      marks: {},
      firstSeenAt: "2026-12-01T00:00:00.000Z",
      lastSeenAt: "2026-12-01T00:00:00.000Z",
      removedAt: null,
      through: { "account.name": "Everyday", "note.length": 4 },
    };
    expect(fieldOf(row, "account.name")).toBe("Everyday");
    expect(fieldOf(row, "note.length")).toBe(4);
    expect(fieldOf(row, "account")).toBe("a1");
    expect(fieldOf({ ...row, through: undefined }, "note.length")).toBe(3);
  });
});
