import {
  addDraftedFields,
  addField,
  addType,
  setAppProperty,
  setButtonRuns,
  removeField,
  removeType,
  renameField,
  renameType,
  setField,
  setTypeProperty,
} from "./app-designer";
import { checkAppSource } from "./app-source";

const SOURCE = `# my bills
title: Bills
types:
  bill:
    key: bill_key                  # one per bill
    titleField: issuer
    stages:
      field: status
      initial: due
      states: [due, paid]
      moves:
        - { from: due, to: [paid] }
    fields:
      bill_key: { type: text, required: true }
      issuer: { type: text, required: true }    # who sends it
      amount: { type: money, currency: currency }
      currency: { type: text }
      due_date: { type: date }
pages:
  - list: bill
    columns: [issuer, amount, { field: due_date, due: { days: 3, unless: { status: paid } } }]
    filters: [status]
    sort: -due_date
    group: { by: issuer, totals: [amount, { field: amount, label: Unpaid, when: { status: due } }] }
  - view: bill
    sections:
      - { title: Bill, fields: [issuer, amount] }
      - { title: When, fields: [due_date] }
`;

const valid = (source: string) => {
  const { definition, errors } = checkAppSource(source);
  expect(errors).toEqual([]);
  return definition!;
};

// M35-U1: each designer edit gives the YAML expected, its comments and order kept
describe("the App designer's edits (M35-T2)", () => {
  it("adds a type with a key field", () => {
    const edited = addType(SOURCE, "issuer");
    expect(edited).toContain("  issuer:\n    key: name\n    fields:\n      name: { type: text, required: true }\n");
    expect(Object.keys(valid(edited).types)).toEqual(["bill", "issuer"]);
    expect(() => addType(SOURCE, "bill")).toThrow(/already/);
  });

  it("renames a type where it is, with its pages", () => {
    const edited = renameType(SOURCE, "bill", "invoice");
    expect(edited).toBe(
      SOURCE.replace("  bill:", "  invoice:").replace("- list: bill", "- list: invoice").replace("- view: bill", "- view: invoice"),
    );
    valid(edited);
  });

  it("removes a type with its pages", () => {
    const edited = removeType(addType(SOURCE, "issuer"), "bill");
    expect(valid(edited).pages).toEqual([]);
    expect(edited).toContain("# my bills");
  });

  it("sets and removes a type's key, title field, title, mine and description", () => {
    let edited = setTypeProperty(SOURCE, "bill", "titleField", "amount");
    expect(edited).toBe(SOURCE.replace("titleField: issuer", "titleField: amount"));
    edited = setTypeProperty(edited, "bill", "titleField", undefined);
    expect(edited).not.toContain("titleField: amount");
    // M74-T4b1: its own title, what people read: first of its properties.
    const titled = setTypeProperty(SOURCE, "bill", "title", "Bills to pay");
    expect(titled).toContain("  bill:\n    title: Bills to pay\n    key: bill_key");
    expect(valid(titled).types.bill).toMatchObject({ title: "Bills to pay", titleField: "issuer" });
    expect(setTypeProperty(titled, "bill", "title", undefined)).toBe(SOURCE);
    edited = setTypeProperty(edited, "bill", "description", "A bill to pay");
    expect(valid(edited).types.bill.description).toBe("A bill to pay");
    expect(setTypeProperty(SOURCE, "bill", "mine", false)).toBe(SOURCE);
  });

  it("adds a field as a line, an enum with values to rename", () => {
    const edited = addField(SOURCE, "bill", "kind", "enum");
    expect(edited).toBe(
      SOURCE.replace("      due_date: { type: date }\n", "      due_date: { type: date }\n      kind: { type: enum, values: [one, two] }\n"),
    );
    valid(edited);
    expect(() => addField(SOURCE, "bill", "amount", "number")).toThrow(/already/);
  });

  it("changes a field's properties on its line, dropping what its new kind can't have", () => {
    expect(setField(SOURCE, "bill", "issuer", { label: "From" })).toBe(
      SOURCE.replace(
        "issuer: { type: text, required: true }    # who sends it",
        "issuer: { type: text, required: true, label: From } # who sends it",
      ),
    );
    expect(setField(SOURCE, "bill", "issuer", { required: false })).toContain(
      "      issuer: { type: text }                    # who sends it\n",
    );
    const number = setField(SOURCE, "bill", "amount", { type: "number" });
    expect(number).toContain("      amount: { type: number }\n");
    const kinds = setField(SOURCE, "bill", "currency", { type: "enum" });
    expect(kinds).toContain("currency: { type: enum, values: [one, two] }");
    expect(setField(kinds, "bill", "currency", { values: ["BGN", "EUR"] })).toContain("currency: { type: enum, values: [BGN, EUR] }");
    expect(() => setField(SOURCE, "bill", "nothing", { label: "x" })).toThrow(/no field/);
  });

  it("renames a field everywhere the App uses it, and nowhere else", () => {
    const edited = renameField(SOURCE, "bill", "issuer", "sender");
    expect(edited).toBe(
      SOURCE.replace("titleField: issuer", "titleField: sender")
        .replace("      issuer: { type: text, required: true }", "      sender: { type: text, required: true }")
        .replace("columns: [issuer,", "columns: [sender,")
        .replace("group: { by: issuer,", "group: { by: sender,")
        .replace("fields: [issuer, amount]", "fields: [sender, amount]"),
    );
    valid(edited);

    const key = renameField(SOURCE, "bill", "bill_key", "id");
    expect(valid(key).types.bill.key).toBe("id");
    const currency = renameField(SOURCE, "bill", "currency", "code");
    expect(valid(currency).types.bill.fields.amount.currency).toBe("code");
    const due = renameField(SOURCE, "bill", "due_date", "due");
    expect(due).toContain("columns: [issuer, amount, { field: due, due: { days: 3, unless: { status: paid } } }]");
    expect(due).toContain("sort: -due\n");
    valid(due);
    expect(() => renameField(SOURCE, "bill", "issuer", "amount")).toThrow(/already/);
  });

  it("renames a field in a page's conditions", () => {
    const source = SOURCE.replace("        - { from: due, to: [paid] }\n", "        - { from: due, to: [paid] }\n")
      .replace("      due_date: { type: date }\n", "      due_date: { type: date }\n      paid: { type: yesno, mine: true }\n")
      .replace("unless: { status: paid }", "unless: { paid: true }");
    valid(source);
    const edited = renameField(source, "bill", "paid", "settled");
    expect(edited).toContain("unless: { settled: true }");
    valid(edited);
  });

  it("removes a field from its type's pages, an emptied list with it", () => {
    const edited = removeField(SOURCE, "bill", "due_date");
    expect(edited).toContain("columns: [issuer, amount]");
    expect(edited).not.toContain("sort: -due_date");
    expect(edited).not.toContain("title: When");
    valid(edited);
    expect(removeField(SOURCE, "bill", "issuer")).not.toContain("group:");
  });

  it("sets the App's title, acronym, description and icon, a new one after the title; a `name:` becomes its title, where it is (M74)", () => {
    let edited = setAppProperty(SOURCE, "title", "Invoices");
    expect(edited).toBe(SOURCE.replace("title: Bills\n", "title: Invoices\n"));
    edited = setAppProperty(edited, "icon", "receipt");
    expect(edited).toBe(SOURCE.replace("title: Bills\n", "title: Invoices\nicon: receipt\n"));
    edited = setAppProperty(edited, "description", "What I pay");
    expect(edited).toBe(SOURCE.replace("title: Bills\n", "title: Invoices\ndescription: What I pay\nicon: receipt\n"));
    edited = setAppProperty(edited, "acronym", "bills");
    expect(edited).toBe(SOURCE.replace("title: Bills\n", "title: Invoices\nacronym: bills\ndescription: What I pay\nicon: receipt\n"));
    expect(setAppProperty(edited, "description", "")).toBe(
      SOURCE.replace("title: Bills\n", "title: Invoices\nacronym: bills\nicon: receipt\n"),
    );
    valid(edited);
    // Row 54: the category after the description, before the icon; empty, taken out.
    const categorised = setAppProperty(edited, "category", "Money");
    expect(categorised).toBe(SOURCE.replace("title: Bills\n", "title: Invoices\nacronym: bills\ndescription: What I pay\ncategory: Money\nicon: receipt\n"));
    valid(categorised);
    expect(setAppProperty(categorised, "category", "")).toBe(edited);
  });
});

describe("a type from a sample (M35-T4)", () => {
  const drafted = {
    id: { type: "text", required: true },
    name: { type: "text", required: true },
    price: { type: "money", currency: "currency" },
    currency: { type: "text" },
    kind: { type: "enum", values: ["hdd", "ssd"] },
  };

  it("adds the kept fields as a new type, each a line", () => {
    const edited = addDraftedFields(SOURCE, "disk", drafted, "id", "name");
    expect(edited).toContain(
      "  disk:\n    key: id\n    titleField: name\n    fields:\n      id: { type: text, required: true }\n      name: { type: text, required: true }\n      price: { type: money, currency: currency }\n      currency: { type: text }\n      kind: { type: enum, values: [hdd, ssd] }\n",
    );
    valid(edited);
  });

  it("drops a currency not kept, and wants the key kept", () => {
    const { currency: _, ...rest } = drafted;
    expect(addDraftedFields(SOURCE, "disk", rest, "id")).toContain("price: { type: money }");
    expect(() => addDraftedFields(SOURCE, "disk", { name: drafted.name }, "id")).toThrow(/key/);
  });

  it("adds to a type only the fields it doesn't have", () => {
    const edited = addDraftedFields(SOURCE, "bill", { issuer: { type: "number" }, reference: { type: "text" } });
    expect(edited).toBe(
      SOURCE.replace("      due_date: { type: date }\n", "      due_date: { type: date }\n      reference: { type: text }\n"),
    );
  });
});

// M72-T10: a button's pipeline picked in the designer
describe("setButtonRuns", () => {
  const app = `title: Shelf
types:
  book:
    key: title
    fields:
      title: { type: text, required: true }
pages:
  - list: book
    actions:
      - { label: Fetch, run: Fetch books } # the feed
      - { label: Other, run: Other }
  - page: book
    actions:
      - label: Again
        run: Fetch books
`;

  it("each button naming it names the one picked; the others, and the comments, stay", () => {
    // The comment is kept at the column it was at.
    const edited = setButtonRuns(app, "Fetch books", "Books in").replace(/ +# the feed/, " # the feed");
    expect(edited).toBe(app.replaceAll("run: Fetch books", "run: Books in"));
  });

  it("an App without buttons, or none naming it, is left as it is", () => {
    expect(setButtonRuns(app, "Nothing", "Books in")).toBe(app);
    expect(setButtonRuns("title: Shelf\n", "Fetch books", "Books in")).toBe("title: Shelf\n");
  });
});
