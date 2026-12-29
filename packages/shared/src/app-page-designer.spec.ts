import { exampleYaml } from "./example-files";
import { addPage, moveListPage, removePage, setPageProperty } from "./app-page-designer";
import { listPageOf } from "./app-pages";
import { checkAppSource } from "./app-source";

const SOURCE = `title: Bills
types:
  bill:
    key: id
    fields:
      id: { type: text, required: true }
      issuer: { type: text }
      amount: { type: money, currency: currency }
      currency: { type: text }
      status: { type: enum, values: [due, paid] }
  shop:
    key: name
    fields:
      name: { type: text, required: true }
pages:
  - list: bill
    columns: [issuer, amount]   # the two I look at
`;

// M37-U: each page edit gives the YAML expected, the rest as written
describe("the Pages tab's edits (M37-T1)", () => {
  it("sets a page's property where it is, keeping its comment", () => {
    expect(setPageProperty(SOURCE, "list", "bill", "columns", ["issuer", "amount", "status"])).toBe(
      SOURCE.replace("columns: [issuer, amount]   #", "columns: [issuer, amount, status] #"),
    );
  });

  it("adds a property where it would be written, a list on one line", () => {
    const edited = setPageProperty(SOURCE, "list", "bill", "menu", { label: "Bills", icon: "receipt" });
    expect(edited).toContain(
      "  - list: bill\n    menu: { label: Bills, icon: receipt }\n    columns: [issuer, amount]   # the two I look at\n",
    );
    const sorted = setPageProperty(SOURCE, "list", "bill", "sort", "-amount");
    expect(sorted).toContain("    columns: [issuer, amount]   # the two I look at\n    sort: -amount\n");
    const grouped = setPageProperty(SOURCE, "list", "bill", "group", {
      by: "status",
      totals: [{ field: "amount", when: { status: "due" } }],
    });
    expect(grouped).toContain(
      "    group: { by: status, totals: [ { field: amount, when: { status: due } } ] }\n"
        .replace(/\[ \{/, "[{")
        .replace(/\} \] \}/, "}] }"),
    );
  });

  // M73-T5: the designer's "Added by hand" box wrote `add`, which wasn't a list page's: the edit was refused.
  it("sets a list's add, after its menu, and takes it away", () => {
    const added = setPageProperty(SOURCE, "list", "bill", "add", true);
    expect(added).toContain("  - list: bill\n    add: true\n    columns: [issuer, amount]   # the two I look at\n");
    expect(checkAppSource(added).errors).toEqual([]);
    expect(setPageProperty(added, "list", "bill", "add", undefined)).toBe(SOURCE);
  });

  // Row 51: a list as cards, written after its add, read as its size, the table again when taken away
  it("sets a list's layout: cards of a size, read so; another layout or size refused; the table again without it", () => {
    const cards = setPageProperty(SOURCE, "list", "bill", "layout", "cards");
    expect(cards).toContain("  - list: bill\n    layout: cards\n    columns: [issuer, amount]   # the two I look at\n");
    expect(listPageOf(checkAppSource(cards).definition!, "bill").cards).toEqual({ size: "medium" });
    const large = setPageProperty(cards, "list", "bill", "layout", { cards: { size: "large" } });
    expect(large).toContain("    layout: { cards: { size: large } }\n");
    expect(listPageOf(checkAppSource(large).definition!, "bill").cards).toEqual({ size: "large" });
    expect(listPageOf(checkAppSource(SOURCE).definition!, "bill").cards).toBeNull();
    expect(listPageOf(checkAppSource(setPageProperty(SOURCE, "list", "bill", "layout", "table")).definition!, "bill").cards).toBeNull();
    for (const wrong of ["grid", { cards: { size: "huge" } }, { cards: { size: "large", rows: 2 } }]) {
      expect(checkAppSource(setPageProperty(SOURCE, "list", "bill", "layout", wrong)).errors[0]?.path).toMatch(/^pages\.0\.layout/);
    }
    expect(setPageProperty(large, "list", "bill", "layout", undefined)).toBe(SOURCE);
  });

  it("removes a property, its default in its place", () => {
    expect(setPageProperty(SOURCE, "list", "bill", "columns", undefined)).toBe(
      SOURCE.replace("    columns: [issuer, amount]   # the two I look at\n", ""),
    );
    expect(setPageProperty(SOURCE, "view", "bill", "fields", undefined)).toBe(SOURCE);
  });

  it("writes a default page on its first change, after its type's pages", () => {
    const view = setPageProperty(SOURCE, "view", "bill", "fields", ["issuer", "amount"]);
    expect(view).toBe(`${SOURCE}  - view: bill\n    fields: [issuer, amount]\n`);
    const shop = addPage(view, "list", "shop");
    expect(shop.endsWith("  - list: shop\n")).toBe(true);
    const before = addPage(SOURCE.replace("  - list: bill\n", "  - view: bill\n"), "list", "bill");
    expect(before).toContain("pages:\n  - list: bill\n  - view: bill\n");
    expect(() => addPage(SOURCE, "list", "bill")).toThrow(/already/);
    expect(() => addPage(SOURCE, "list", "nope")).toThrow(/no type/);
    const none = SOURCE.slice(0, SOURCE.indexOf("pages:"));
    expect(addPage(none, "form", "bill")).toBe(`${none}pages:\n  - form: bill\n`);
  });

  it("writes a view's sections a line each", () => {
    const edited = setPageProperty(SOURCE, "view", "bill", "sections", [
      { title: "Bill", fields: ["issuer", "amount"] },
      { title: "More", fields: ["status"] },
    ]);
    expect(edited).toContain(
      "  - view: bill\n    sections:\n      - { title: Bill, fields: [issuer, amount] }\n      - { title: More, fields: [status] }\n",
    );
  });

  it("removes a page and moves a list in the menu", () => {
    expect(removePage(SOURCE, "list", "bill")).toBe(SOURCE.slice(0, SOURCE.indexOf("pages:")));
    const two = addPage(SOURCE, "list", "shop");
    expect(moveListPage(two, "shop", -1)).toContain("pages:\n  - list: shop\n  - list: bill\n");
    expect(moveListPage(two, "bill", -1)).toBe(two);
  });

  it("gives a page the App check passes, from each template's", () => {
    const bills = exampleYaml("apps/bills.yaml");
    const edited = setPageProperty(setPageProperty(bills, "list", "bill", "sort", "-amount"), "view", "bill", "fields", ["issuer"]);
    expect(checkAppSource(edited).errors).toEqual([]);
    expect(edited).toContain("  - view: bill\n    fields: [issuer]\n");
    expect(() => setPageProperty(SOURCE, "list", "bill", "sections", [])).toThrow(/no sections/);
  });
});
