import { type AppListView, type PageColumn, type ViewRow } from "@realentity/storm-shared";
import { csvCell, listCsv } from "./type-csv";

const row = (key: string, value: Record<string, unknown>, extra: Partial<ViewRow> = {}): ViewRow => ({
  key,
  value,
  marks: {},
  firstSeenAt: "2026-12-01T10:00:00.000Z",
  lastSeenAt: "2026-12-01T10:00:00.000Z",
  removedAt: null,
  ...extra,
});

const columns: PageColumn[] = [
  { field: "payee", label: "Payee", as: "text" },
  { field: "amount", label: "Amount", as: "money", currency: "currency" },
  { field: "due", label: "Due", as: "date" },
  { field: "status", label: "Status", as: "badge", titles: { paid: "Paid" } },
  { field: "autopay", label: "Autopay", as: "yesno" },
  { field: "tags", label: "Tags", as: "text" },
  { field: "account", label: "Account", as: "text" },
  { field: "scan", label: "Scan", as: "file" },
];
const view = (rows: ViewRow[], extra: Partial<AppListView> = {}) =>
  listCsv({ page: { columns, group: null } as unknown as AppListView["page"], rows, groups: null, ...extra });
const lines = (csv: string) => csv.replace(/^\uFEFF/, "").split("\r\n");

// M68-T4: a list as CSV, its values as the list shows them
describe("a list as CSV (M68)", () => {
  it("has a heading of the columns' labels and a line per row, each value as shown, UTF-8 with its mark, CRLF", () => {
    const csv = view([
      row(
        "b1",
        {
          payee: "Water Co",
          amount: 21,
          currency: "EUR",
          due: "2026-11-25",
          status: "paid",
          autopay: true,
          tags: ["home", "utilities"],
          account: "a1",
          scan: { id: "f1", name: "bill.pdf", mime: "application/pdf", size: 10 },
        },
        { titles: { account: "Everyday" } },
      ),
      row("b2", { payee: "Power Co", amount: "n/a", due: "soon", autopay: false }),
      row("b3", { payee: "Gas Co", autopay: 1 }),
    ]);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(lines(csv)).toEqual([
      "Payee,Amount,Due,Status,Autopay,Tags,Account,Scan",
      'Water Co,21.00 EUR,2026-11-25,Paid,yes,"home, utilities",Everyday,bill.pdf',
      "Power Co,n/a,soon,,no,,,",
      "Gas Co,,,,yes,,,",
      "",
    ]);
  });

  it("shows a sealed value as ***, money without a currency as its amount, a date-time as its day", () => {
    const sealed = {
      $sealed: { at: "x", ciphertext: "c", iv: "i", authTag: "t", wrappedDek: "w", keyVersion: 1, hash: "h", hashKeyVersion: 1 },
    };
    const csv = listCsv({
      page: {
        columns: [
          { field: "token", label: "Token", as: "text" },
          { field: "fee", label: "Fee", as: "money" },
          { field: "at", label: "At", as: "date" },
        ],
        group: null,
      } as unknown as AppListView["page"],
      rows: [row("r1", { token: sealed, fee: 3.5, at: "2026-12-01T22:30:00.000Z" })],
      groups: null,
    });
    expect(lines(csv)[1]).toBe("***,3.50,2026-12-01");
  });

  it("starts each row of a grouped list with its group's label, as the list names it", () => {
    const csv = view(
      [
        row("b1", { payee: "Water Co", status: "paid" }),
        row("b2", { payee: "Power Co" }),
        row("b3", { payee: "Gas Co", tags: ["home"] }, { group: "home" }),
      ],
      {
        page: {
          columns: columns.slice(0, 1),
          group: { by: { field: "status", label: "Status", as: "badge" }, period: null, totals: [] },
        } as unknown as AppListView["page"],
        groups: [
          { value: "paid", label: "Paid", count: 1, totals: [] },
          { value: null, label: "—", count: 1, totals: [] },
          { value: "home", label: "Home", count: 1, totals: [] },
        ],
      },
    );
    expect(lines(csv).slice(0, 4)).toEqual(["Status,Payee", "Paid,Water Co", "—,Power Co", "Home,Gas Co"]);
  });

  it("quotes a cell with a comma, a quote or a line break, and keeps a would-be formula as text", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("two\nlines")).toBe('"two\nlines"');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("@sum")).toBe("'@sum");
    expect(csvCell("-cmd")).toBe("'-cmd");
    expect(csvCell("\tx")).toBe("'\tx");
    // A negative amount stays a number.
    expect(csvCell("-12.50")).toBe("-12.50");
    expect(csvCell("-12.50 EUR")).toBe("-12.50 EUR");
    expect(csvCell("-5")).toBe("-5");
  });
});
