import { exampleYaml } from "./example-files";
import { listPageOf } from "./app-pages";
import { sampleRows } from "./app-preview";
import { checkAppSource } from "./app-source";

// M37-T2: a type with no entities yet still shows its pages, from made-up ones
describe("the preview's made-up entities (M37-T2)", () => {
  const bills = checkAppSource(exampleYaml("apps/bills.yaml")).definition!;
  const rows = sampleRows("bill", bills.types.bill, 6, new Date("2026-11-07T10:00:00Z"));

  it("gives each field a value of its kind, the key its own", () => {
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((r) => r.key)).size).toBe(6);
    const first = rows[0].value;
    expect(typeof first.amount).toBe("number");
    expect(first.currency).toBe("EUR");
    expect(first.due_date).toBe("2026-10-24");
    expect(first.from).toMatch(/@example\.org$/);
  });

  it("spreads them so groups, sorts, stages and due dates show", () => {
    expect(new Set(rows.map((r) => r.value.status))).toEqual(new Set(["due", "paid"]));
    expect(new Set(rows.map((r) => String(r.value.month).slice(0, 7))).size).toBeGreaterThan(1);
    expect(rows.some((r) => String(r.value.due_date) < "2026-11-07")).toBe(true);
    expect(rows.some((r) => String(r.value.due_date) > "2026-11-07")).toBe(true);
    // Every column of the page has a value.
    for (const column of listPageOf(bills, "bill").columns) expect(rows[0].value[column.field]).toBeDefined();
  });
});
