import { AppDefinitionSchema, givenAs, keyOf, nextValue } from "./app";
import { listPageOf, stateTitles, typeTitle, viewPageOf } from "./app-pages";
import { reportPageOf } from "./app-report";
import { distinctValues } from "./app-sources";
import { type ViewRow } from "./view";
import { plainIssues } from "./app-source";
import { keyAcronym } from "./storm-signature";

// M74-T4b2: the keys of an App's types, fields and states are acronyms (snake_case); outside data is read so
describe("the keys of types, fields and states (M74-T4b2)", () => {
  const BILL = {
    key: "number",
    fields: { number: { type: "text", required: true }, due_date: { type: "date" }, company: { type: "text" }, "issuer.legal_name": { type: "text" } },
    stages: { field: "status", initial: "to_pay", states: ["to_pay", "paid"], moves: [{ from: "to_pay", to: ["paid"], by: ["me"] }] },
  };
  const app = (types: object, more: object = {}) => ({ title: "Bills", types, ...more });
  const problems = (definition: object) => {
    const parsed = AppDefinitionSchema.safeParse(definition);
    return parsed.success ? [] : plainIssues(parsed.error.issues).map((i) => `${i.path.join(".")}: ${i.message}`);
  };

  it("takes snake_case keys for types, fields, a dotted field's parts, states and uses", () => {
    expect(problems(app({ bill: BILL, job_offer: { key: "id", fields: { id: { type: "text" } } } }))).toEqual([]);
  });

  it.each([
    ["a type in PascalCase", app({ Bill: BILL })],
    ["a type in camelCase", app({ jobOffer: { key: "id", fields: { id: { type: "text" } } } })],
    ["a type of 65 characters", app({ [`b${"x".repeat(64)}`]: { key: "id", fields: { id: { type: "text" } } } })],
    ["a type with a double _", app({ job__offer: { key: "id", fields: { id: { type: "text" } } } })],
    ["a type starting with a digit", app({ "2bill": { key: "id", fields: { id: { type: "text" } } } })],
    ["a field in camelCase", app({ bill: { ...BILL, fields: { ...BILL.fields, dueDate: { type: "date" } } } })],
    ["a field with a dash", app({ bill: { ...BILL, fields: { ...BILL.fields, "due-date": { type: "date" } } } })],
    ["a dotted field's part in camelCase", app({ bill: { ...BILL, fields: { ...BILL.fields, "issuer.legalName": { type: "text" } } } })],
    ["a field of 65 characters", app({ bill: { ...BILL, fields: { ...BILL.fields, [`f${"x".repeat(64)}`]: { type: "text" } } } })],
    ["a state with a space", app({ bill: { ...BILL, stages: { ...BILL.stages, states: ["to_pay", "In review"] } } })],
    ["a state in camelCase", app({ bill: { ...BILL, stages: { ...BILL.stages, initial: "toPay", states: ["toPay", "paid"], moves: [] } } })],
    ["a stage's field in camelCase", app({ bill: { ...BILL, stages: { ...BILL.stages, field: "billStatus" } } })],
    ["a use in PascalCase", app({ bill: BILL }, { uses: { Payee: { from: { app: "contacts", type: "contact" }, fields: ["name"] } } })],
    ["a ref to a type in PascalCase", app({ bill: { ...BILL, fields: { ...BILL.fields, payee: { type: "ref", to: "Payee" } } }, payee: { key: "id", fields: { id: { type: "text" } } } })],
    ["a page of a type in PascalCase", app({ bill: BILL }, { pages: [{ list: "Bill" }] })],
  ])("refuses %s", (_, definition) => {
    expect(problems(definition)).not.toEqual([]);
  });

  it("says what a key should be", () => {
    expect(problems(app({ Bill: BILL }))).toEqual(['types.Bill: a type name, e.g. "job" or "job_offer": snake_case']);
    expect(problems(app({ bill: { ...BILL, fields: { ...BILL.fields, dueDate: { type: "date" } } } }))).toEqual([
      'types.bill.fields.dueDate: a field name, e.g. "salary" or "company.name": snake_case',
    ]);
    expect(problems(app({ bill: { ...BILL, stages: { ...BILL.stages, states: ["to_pay", "In review"] } } })).join("\n")).toMatch(/in_review/);
  });

  it("says what acronym a key of another shape would be, only to name it", () => {
    expect(keyAcronym("dueDate")).toBe("due_date");
    expect(keyAcronym("DueDate")).toBe("due_date");
    expect(keyAcronym("due-date")).toBe("due_date");
    expect(keyAcronym("due_date")).toBe("due_date");
    expect(keyAcronym("URLPath")).toBe("url_path");
    expect(keyAcronym("pageURL")).toBe("page_url");
    expect(keyAcronym("item2Name")).toBe("item2_name");
    expect(keyAcronym("Дата")).toBe("data");
    expect(keyAcronym("__")).toBeNull();
  });

  const type = AppDefinitionSchema.parse(app({ bill: BILL })).types.bill;

  it("matches an item's keys to the fields exactly: a key of another shape fills nothing and is kept as it came", () => {
    const item = { number: "B-1", dueDate: "2026-12-01", issuer: { legalName: "Acme" } };
    const saved = nextValue(type, item, null);
    expect(saved).toMatchObject({ key: "B-1", rejected: false, value: { number: "B-1", dueDate: "2026-12-01", issuer: { legalName: "Acme" } } });
    expect(saved.value).not.toHaveProperty("due_date");
    expect(saved.value.issuer).not.toHaveProperty("legal_name");
    expect(saved.sent).toEqual(["number"]);
    expect(item).toEqual({ number: "B-1", dueDate: "2026-12-01", issuer: { legalName: "Acme" } });
  });

  it("says where an item gives a field under another key, so it is mapped before the save", () => {
    expect(nextValue(type, { number: "B-1", dueDate: "2026-12-01", issuer: { legalName: "Acme" } }, null).problems).toEqual([
      'due_date isn\'t given: the item has "dueDate"; map it to due_date before the save (data.mapTo)',
      'issuer.legal_name isn\'t given: the item has "issuer.legalName"; map it to issuer.legal_name before the save (data.mapTo)',
    ]);
    expect(nextValue(type, { number: "B-1", dueDate: "2026-12-01", "due-date": "2026-11-01" }, null).problems).toEqual([
      'due_date isn\'t given: the item has "dueDate" and "due-date"; map it to due_date before the save (data.mapTo)',
    ]);
  });

  it("finds the keys of another shape at the level where a field's path stops; none when it is given or nothing is like it", () => {
    expect(givenAs({ dueDate: 1 }, "due_date")).toEqual(["dueDate"]);
    expect(givenAs({ issuer: { LegalName: "A", legalName: "B" } }, "issuer.legal_name")).toEqual(["issuer.LegalName", "issuer.legalName"]);
    expect(givenAs({ Issuer: { legal_name: "A" } }, "issuer.legal_name")).toEqual(["Issuer"]);
    expect(givenAs({ due_date: 1, dueDate: 2 }, "due_date")).toEqual([]);
    expect(givenAs({ paid: true }, "due_date")).toEqual([]);
    expect(givenAs({ issuer: "Acme" }, "issuer.legal_name")).toEqual([]);
    expect(givenAs({ issuer: [{ legalName: "A" }] }, "issuer.legal_name")).toEqual([]);
    // A list is no level of a dotted field: its indexes aren't keys ("0" would be read as x_0).
    expect(givenAs({ list: ["a"] }, "list.x_0")).toEqual([]);
  });

  it("refuses an item whose key is only under another shape, saying which; the key read exactly too", () => {
    const saved = nextValue(type, { Number: "B-1", due_date: "2026-12-01" }, null);
    expect(saved).toMatchObject({ rejected: true, key: null, problems: ['number isn\'t given: the item has "Number"; map it to number before the save (data.mapTo)'] });
    expect(keyOf(type, { Number: "B-1" })).toBeNull();
    expect(keyOf(type, { number: "B-1", Number: "B-2" })).toBe("B-1");
  });

  it("takes a key that is the field's acronym; another shape beside it is kept as it came, unsaid", () => {
    const saved = nextValue(type, { number: "B-1", due_date: "2026-12-01", dueDate: "2026-11-01" }, null);
    expect(saved).toMatchObject({ rejected: false, problems: [], value: { number: "B-1", due_date: "2026-12-01", dueDate: "2026-11-01" } });
  });

  it("says nothing of another shape when the item gives the field, even as an empty value", () => {
    const saved = nextValue(type, { number: "B-1", due_date: "", dueDate: "2026-12-01" }, null);
    expect(saved.problems).toEqual([]);
  });

  it("keeps what a field had when the item gives it only under another shape", () => {
    const saved = nextValue(type, { number: "B-1", dueDate: "2027-01-01" }, { number: "B-1", due_date: "2026-12-01" });
    expect(saved.value).toMatchObject({ due_date: "2026-12-01", dueDate: "2027-01-01" });
    expect(saved.sent).toEqual(["number"]);
  });

  it("shows a type and its states by their titles, else ones made from their acronyms", () => {
    const definition = AppDefinitionSchema.parse(
      app(
        { bill: { ...BILL, stages: { ...BILL.stages, titles: { paid: "Paid off" } } }, job_offer: { title: "Offers", key: "id", fields: { id: { type: "text" }, at: { type: "date" } } } },
        { pages: [{ report: "bill", date: "due_date", tiles: [{ label: "Bills", count: true }] }] },
      ),
    );
    expect(typeTitle(definition.types.bill, "bill")).toBe("Bill");
    expect(typeTitle(definition.types.job_offer, "job_offer")).toBe("Offers");
    expect(stateTitles(definition.types.bill.stages!)).toEqual({ to_pay: "To pay", paid: "Paid off" });
    expect(listPageOf(definition, "job_offer").label).toBe("Offers");
    expect(listPageOf(definition, "bill").label).toBe("Bill");
    expect(viewPageOf(definition, "bill").stages).toMatchObject({ states: ["to_pay", "paid"], titles: { to_pay: "To pay", paid: "Paid off" } });
    expect(reportPageOf(definition, "bill")?.label).toBe("Bill report");
    // M74-T4c: the type's own title, beside its acronym, whatever the menu says.
    expect([listPageOf(definition, "job_offer").typeTitle, viewPageOf(definition, "job_offer").typeTitle, listPageOf(definition, "bill").typeTitle]).toEqual(["Offers", "Offers", "Bill"]);
    expect(reportPageOf(definition, "bill")?.typeTitle).toBe("Bill");
  });

  it("shows the stage's states by their titles wherever a page shows them: a column, a filter, a row's moves, a group, a source", () => {
    const definition = AppDefinitionSchema.parse(
      app(
        {
          bill: { ...BILL, stages: { ...BILL.stages, titles: { paid: "Paid off" } } },
          payment: { key: "id", mine: true, fields: { id: { type: "text" }, bill: { type: "ref", to: "bill" } } },
        },
        {
          pages: [
            { list: "bill", columns: ["number", "status"], filters: ["status"], group: { by: "status" }, moves: true },
            { view: "bill", related: [{ type: "payment", by: "bill" }] },
            { list: "payment" },
          ],
        },
      ),
    );
    const titles = { to_pay: "To pay", paid: "Paid off" };
    const list = listPageOf(definition, "bill");
    expect(list.columns.find((c) => c.field === "status")).toMatchObject({ titles });
    expect(list.columns.find((c) => c.field === "number")).not.toHaveProperty("titles");
    expect(list.group?.by).toMatchObject({ field: "status", titles });
    expect(list.filters.find((f) => f.field === "status")?.values).toEqual([
      { value: "to_pay", label: "To pay" },
      { value: "paid", label: "Paid off" },
    ]);
    expect(list.moves).toEqual({ field: "status", to: { to_pay: ["paid"], paid: [] }, titles });
    const row = (key: string, status: string): ViewRow => ({ key, value: { number: key, status }, marks: {}, firstSeenAt: "2026-11-20T10:00:00.000Z", lastSeenAt: "2026-11-20T10:00:00.000Z", removedAt: null });
    expect(distinctValues(definition.types.bill, "status", false, [row("a", "to_pay"), row("b", "paid"), row("c", "paid")], "UTC")).toEqual(
      expect.arrayContaining([
        { value: "to_pay", label: "To pay", count: 1 },
        { value: "paid", label: "Paid off", count: 2 },
      ]),
    );
  });
});
