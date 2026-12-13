import { parse as parseYaml } from "yaml";
import { AppDefinitionSchema, declaredOnly, identifiedUses, narrowedType, useProblems } from "./app";
import { viewPageOf } from "./app-pages";
import { readAppPackage, toAppPackage } from "./app-package";

const app = (uses: unknown, types: Record<string, unknown> = { expense: { key: "id", fields: { id: { type: "text" } } } }) =>
  AppDefinitionSchema.safeParse({ title: "Report", types, uses });
const issues = (result: ReturnType<typeof app>) => (result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`));

const BILL = AppDefinitionSchema.parse(
  parseYaml(`
title: Bills
types:
  bill:
    mine: true
    key: bill_key
    fields:
      bill_key: { type: text }
      issuer: { type: text }
      amount: { type: money }
      note: { type: longtext, encrypted: true }
      scan: { type: file }
      token: { type: credential, for: api.example.com }
`),
).types.bill;

// M66-U1: `uses:` in the App format: a local name, the App and type it names, the fields read
describe("an App's uses (M66)", () => {
  it("reads a use: from, fields, help, optional", () => {
    const result = app({ bill: { from: { app: "bills", type: "bill" }, fields: ["issuer", "amount"], help: "For the report", optional: true } });
    expect(result.success).toBe(true);
    expect(result.data?.uses).toEqual({ bill: { from: { app: "bills", type: "bill" }, fields: ["issuer", "amount"], help: "For the report", optional: true } });
    expect(issues(app({ bill: { from: { app: "bills", type: "bill" }, fields: ["issuer"], optional: "yes" } }))).toEqual([
      "uses.bill.optional: Invalid input: expected boolean, received string",
    ]);
  });

  it("refuses a use named as one of its own types, fields named twice or none, and anything else in it", () => {
    expect(issues(app({ expense: { from: { app: "bills", type: "bill" }, fields: ["issuer"] } }))).toEqual([
      "uses.expense: \"expense\" is a type of this App: give the use another name (e.g. bills_expense)",
    ]);
    expect(issues(app({ bill: { from: { app: "bills", type: "bill" }, fields: ["issuer", "issuer"] } }))).toEqual(["uses.bill.fields: a field is named once"]);
    expect(issues(app({ bill: { from: { app: "bills", type: "bill" }, fields: [] } }))).toEqual(["uses.bill.fields: at least one field"]);
    expect(issues(app({ bill: { from: { app: "bills", type: "bill" }, fields: ["issuer"], write: true } }))).toEqual([
      'uses.bill: Unrecognized key: "write"',
    ]);
    // M74-T4b2: a use's name and the type it reads are acronyms (snake_case).
    expect(issues(app({ Bill: { from: { app: "bills", type: "bill" }, fields: ["issuer"] } }))).toEqual(["uses.Bill: Invalid key in record"]);
    expect(issues(app({ bill: { from: { app: "bills", type: "Bill" }, fields: ["issuer"] } }))).toEqual(['uses.bill.from.type: a type name, e.g. "bill"']);
  });

  it("M66-T6: a field under mine: fits only where it is mine (a field of mine, or a type of mine), and only one it reads", () => {
    const contacts = AppDefinitionSchema.parse(
      parseYaml(`
title: Contacts
types:
  person:
    key: id
    fields:
      id: { type: text }
      email: { type: email, mine: true }
      phone: { type: text }
`),
    ).types.person;
    expect(useProblems({ fields: ["email", "phone"], mine: ["email"] }, contacts)).toEqual([]);
    expect(useProblems({ fields: ["email", "phone"], mine: ["email", "phone"] }, contacts)).toEqual(["phone isn't a field of mine there (typed by me)"]);
    expect(useProblems({ fields: ["issuer"], mine: ["issuer"] }, BILL)).toEqual([]);
    expect(issues(app({ person: { from: { app: "contacts", type: "person" }, fields: ["email"], mine: ["phone"] } }))).toEqual([
      'uses.person.mine.0: "phone" isn\'t one of its fields (email)',
    ]);
  });

  it("a type fits a use when it has the fields, none encrypted, a credential or a file", () => {
    expect(useProblems({ fields: ["issuer", "amount"] }, BILL)).toEqual([]);
    expect(useProblems({ fields: ["issuer", "vat", "note", "scan", "token"] }, BILL)).toEqual([
      'it has no field "vat"',
      "note is encrypted",
      "scan is a file",
      "token is a credential",
    ]);
  });

  it("a ref points at a use; never matching through it; an unknown one lists the uses too", () => {
    const expense = (bill: Record<string, unknown>) => ({ expense: { key: "id", fields: { id: { type: "text" }, parent: { type: "ref", to: "expense" }, bill: { type: "ref", ...bill } } } });
    const use = { bill: { from: { app: "bills", type: "bill" }, fields: ["bill_key", "issuer"] } };
    expect(issues(app(use, expense({ to: "bill" })))).toEqual([]);
    expect(issues(app(use, { expense: { key: "id", fields: { id: { type: "text" }, bills: { type: "list", of: "ref", to: "bill" } } } }))).toEqual([]);
    expect(issues(app(use, expense({ to: "bill", match: "parent" })))).toEqual(["types.expense.fields.bill.match: bill is another App's type (a use): a ref to it can't match"]);
    expect(issues(app(use, expense({ to: "invoice" })))).toEqual(['types.expense.fields.bill.to: there is no type "invoice" (types: expense; uses: bill)']);
    expect(issues(app(undefined, expense({ to: "invoice" })))).toEqual(['types.expense.fields.bill.to: there is no type "invoice" (types: expense)']);
  });

  it("M76: a field's select reads a use by the fields it declares only; a related list doesn't group by a ref to one", () => {
    const withSelect = (fields: Record<string, unknown>, extra: unknown[] = []) =>
      AppDefinitionSchema.safeParse({
        title: "Report",
        types: {
          expense: { key: "id", fields: { id: { type: "text" }, bill: { type: "ref", to: "bill" }, ...fields } },
          note: { key: "id", fields: { id: { type: "text" }, expense: { type: "ref", to: "expense" }, bill: { type: "ref", to: "bill" } } },
        },
        uses: { bill: { from: { app: "bills", type: "bill" }, fields: ["bill_key", "issuer", "due_date"] } },
        pages: [{ list: "expense" }, ...extra],
      });
    const select = (s: unknown) => ({ control: { select: s } });
    expect(
      issues(
        withSelect({
          bill: { type: "ref", to: "bill", ...select({ where: [{ field: "due_date", op: "gte", value: "2026-11-01" }], sort: "-due_date", display: "issuer" }) },
          issuer: { type: "text", ...select({ from: "bill", value: "issuer", display: "issuer" }) },
          newest: { type: "text", ...select({ from: "bill", sort: "-@firstSeen" }) },
        }),
      ),
    ).toEqual([]);
    expect(issues(withSelect({ issuer: { type: "text", ...select({ from: "bill", where: [{ field: "account", op: "eq", value: "x" }], sort: "vat", value: "ref", display: "note" }) } }))).toEqual([
      'types.expense.fields.issuer.control.select.where.0.field: bill is read only by the fields it declares: "account" isn\'t one (bill_key, issuer, due_date)',
      'types.expense.fields.issuer.control.select.sort: bill is read only by the fields it declares: "vat" isn\'t one (bill_key, issuer, due_date)',
      'types.expense.fields.issuer.control.select.value: bill is read only by the fields it declares: "ref" isn\'t one (bill_key, issuer, due_date)',
      'types.expense.fields.issuer.control.select.display: bill is read only by the fields it declares: "note" isn\'t one (bill_key, issuer, due_date)',
    ]);
    expect(issues(withSelect({}, [{ view: "expense", related: [{ type: "note", by: "expense", group: "bill" }] }]))).toEqual([
      "pages.1.related.0.group: bill points at another App's type (bill): a related list groups by a ref to this App's own types",
    ]);
  });

  it("identified: a use a ref points at, or a text field's select of it that doesn't say what it holds and shows, needs the chosen type's key and title", () => {
    const definition = (types: Record<string, unknown>) =>
      AppDefinitionSchema.parse({
        title: "Report",
        types,
        uses: {
          bill: { from: { app: "bills", type: "bill" }, fields: ["issuer"] },
          payment: { from: { app: "bills", type: "payment" }, fields: ["issuer"] },
        },
        pages: [{ list: Object.keys(types)[0] }],
      });
    const plain = { expense: { key: "id", fields: { id: { type: "text" } } } };
    const withText = (select: unknown) => ({ expense: { key: "id", fields: { id: { type: "text" }, pick: { type: "text", control: { select } } } } });
    expect(identifiedUses(definition(plain))).toEqual(new Set());
    // No uses, a view page, a list without selects: none.
    expect(identifiedUses(AppDefinitionSchema.parse({ title: "Plain", types: plain, pages: [{ view: "expense" }, { list: "expense" }] }))).toEqual(new Set());
    expect(identifiedUses(definition({ expense: { key: "id", fields: { id: { type: "text" }, bill: { type: "ref", to: "bill" } } } }))).toEqual(new Set(["bill"]));
    expect(identifiedUses(definition(withText({ from: "payment", value: "issuer", display: "issuer" })))).toEqual(new Set());
    expect(identifiedUses(definition(withText({ from: "payment", value: "issuer" })))).toEqual(new Set(["payment"]));
    expect(identifiedUses(definition(withText({ from: "bill" })))).toEqual(new Set(["bill"]));

    // The key and title field among the fields; a type without a title field shows its key.
    const titled = { ...BILL, titleField: "issuer" };
    expect(useProblems({ fields: ["issuer"] }, titled, true)).toEqual(["its key bill_key isn't among the fields read (a ref holds it)"]);
    expect(useProblems({ fields: ["bill_key"] }, titled, true)).toEqual(["its title field issuer isn't among the fields read (a ref shows it)"]);
    expect(useProblems({ fields: ["bill_key", "issuer"] }, titled, true)).toEqual([]);
    expect(useProblems({ fields: ["bill_key"] }, BILL, true)).toEqual([]);
    expect(useProblems({ fields: ["issuer"] }, titled, false)).toEqual([]);
  });

  it("the chosen type as a use reads it: its declared fields, its stages only with their field; an entity's declared fields at their paths", () => {
    const staged = AppDefinitionSchema.parse(
      parseYaml(`
title: Bills
types:
  bill:
    key: bill_key
    stages: { field: status, initial: due, states: [due, paid], moves: [{ from: due, to: [paid] }] }
    fields:
      bill_key: { type: text }
      issuer: { type: text }
      account: { type: text }
`),
    ).types.bill;
    expect(Object.keys(narrowedType(staged, { fields: ["bill_key", "status"] }).fields)).toEqual(["bill_key", "status"]);
    expect(narrowedType(staged, { fields: ["bill_key", "status"] }).stages?.field).toBe("status");
    expect(narrowedType(staged, { fields: ["bill_key", "issuer"] }).stages).toBeUndefined();
    expect(declaredOnly({ bill_key: "b1", issuer: "Power Co", account: "BG00", address: { city: "Sofia", street: "Main" } }, ["issuer", "address.city", "missing"])).toEqual({
      issuer: "Power Co",
      address: { city: "Sofia" },
    });
  });

  it("a form's ref to a use says so, for its choices", () => {
    const definition = AppDefinitionSchema.parse({
      title: "Report",
      types: { expense: { key: "id", mine: true, fields: { id: { type: "text" }, bill: { type: "ref", to: "bill" }, note: { type: "ref", to: "expense" } } } },
      uses: { bill: { from: { app: "bills", type: "bill" }, fields: ["bill_key"] } },
    });
    const form = viewPageOf(definition, "expense").form;
    expect(form.find((f) => f.field === "bill")).toMatchObject({ ref: "bill", use: true });
    expect(form.find((f) => f.field === "note")).toMatchObject({ ref: "expense" });
    expect(form.find((f) => f.field === "note")).not.toHaveProperty("use");
  });

  it("stays in an App file, at its top, as types and pages do", () => {
    const read = readAppPackage(`app:
  title: Report
types:
  expense:
    key: id
    fields: { id: { type: text } }
uses:
  bill:
    from: { app: bills, type: bill }
    fields: [issuer]
`);
    expect(read.errors).toEqual([]);
    const source = read.documents[0].source;
    expect(AppDefinitionSchema.parse(parseYaml(source)).uses).toEqual({ bill: { from: { app: "bills", type: "bill" }, fields: ["issuer"] } });

    // Exported with its pipelines and read back: the use is still there, as written.
    const exported = toAppPackage(source, ["title: Report · Sum\napp: Report\nsteps: []\n"]);
    expect(exported).toContain("uses:\n  bill:\n    from: { app: bills, type: bill }\n    fields: [ issuer ]\n");
    const again = readAppPackage(exported);
    expect(again.errors).toEqual([]);
    expect(AppDefinitionSchema.parse(parseYaml(again.documents[0].source)).uses).toEqual({ bill: { from: { app: "bills", type: "bill" }, fields: ["issuer"] } });
  });
});
