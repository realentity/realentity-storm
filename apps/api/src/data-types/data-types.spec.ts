import { checkAppSource, type CompiledDefinition } from "@realentity/storm-shared";
import { dataTypesOf, type DataApp, type DataPipeline } from "./data-types";

const app = (appId: string, name: string, source: string, ids: Record<string, string> = {}): DataApp => ({
  appId,
  name,
  acronym: name.toLowerCase(),
  definition: checkAppSource(source).definition!,
  typeId: (type) => ids[type] ?? null,
});

const pipeline = (
  pipelineId: string,
  appId: string,
  name: string,
  trigger: CompiledDefinition["trigger"],
  steps: [string, Record<string, unknown>][],
): DataPipeline => ({
  pipelineId,
  name,
  appId,
  definition: { trigger, steps: steps.map(([type, w], i) => ({ id: `s${i}`, type, with: w })) },
});

const BILLS = `title: Bills
types:
  bill:
    key: number
    fields:
      number: { type: text }
      amount: { type: money, currency: currency, required: true }
      currency: { type: text }
      paid: { type: yesno, mine: true, label: Paid }
      token: { type: text, encrypted: true }
  vendor:
    title: Supplier
    key: name
    mine: true
    fields: { name: { type: text } }
pages:
  - list: bill
`;

const PAPERS = `title: Papers
types:
  paper:
    key: id
    fields: { id: { type: text }, bill: { type: ref, to: bill }, tags: { type: list, of: text } }
uses:
  bill: { from: { app: bills, type: bill }, fields: [number, amount] }
pages:
  - list: paper
`;

describe("the Data page's types (M68-T1)", () => {
  const bills = app("a-bills", "Bills", BILLS, { bill: "t-bill", vendor: "t-vendor" });
  const papers = app("a-papers", "Papers", PAPERS, { paper: "t-paper" });
  const uses = [{ appId: "a-papers", name: "bill", sourceAppId: "a-bills", sourceType: "bill" }];
  const pipelines = [
    pipeline("p-import", "a-bills", "Bills · Import", "manual", [
      ["data.mapTo", { type: "bill" }],
      ["data.save", { type: "bill" }],
    ]),
    pipeline("p-remind", "a-bills", "Bills · Remind", { on: "entity.changed", type: "bill", field: "paid" }, [
      ["data.read", { type: "vendor" }],
    ]),
    pipeline("p-report", "a-papers", "Papers · Report", "manual", [
      ["data.read", { type: "bill" }],
      ["data.save", { type: "paper" }],
    ]),
    // Another of Papers', not reading its use: not the Bill's.
    pipeline("p-tag", "a-papers", "Papers · Tag", "manual", [["data.save", { type: "paper" }]]),
  ];
  const view = dataTypesOf(
    [papers, bills],
    [
      { appId: "a-papers", type: "bill", count: 99 },
      { appId: "a-bills", type: "bill", count: 7 },
    ],
    uses,
    pipelines,
  );

  it("lists each App by title, its types by title, with ids and counts (none kept: 0)", () => {
    expect(view.apps.map((a) => [a.appId, a.app, a.acronym, a.types.map((t) => [t.typeId, t.type, t.title, t.count, t.mine])])).toEqual([
      [
        "a-bills",
        "Bills",
        "bills",
        [
          ["t-bill", "bill", "Bill", 7, false],
          ["t-vendor", "vendor", "Supplier", 0, true],
        ],
      ],
      ["a-papers", "Papers", "papers", [["t-paper", "paper", "Paper", 0, false]]],
    ]);
  });

  it("gives each field's kind and marks: required, mine, encrypted; a ref's type, a list's kind, a label", () => {
    const [bill] = view.apps[0].types;
    expect(bill.fields).toEqual([
      { name: "number", kind: "text", required: false, mine: false, encrypted: false },
      { name: "amount", kind: "money", required: true, mine: false, encrypted: false },
      { name: "currency", kind: "text", required: false, mine: false, encrypted: false },
      { name: "paid", label: "Paid", kind: "yesno", required: false, mine: true, encrypted: false },
      { name: "token", kind: "text", required: false, mine: false, encrypted: true },
    ]);
    expect(view.apps[1].types[0].fields).toEqual([
      { name: "id", kind: "text", required: false, mine: false, encrypted: false },
      { name: "bill", kind: "ref", to: "bill", required: false, mine: false, encrypted: false },
      { name: "tags", kind: "list", of: "text", required: false, mine: false, encrypted: false },
    ]);
    // A type of mine: every field is mine.
    expect(view.apps[0].types[1].fields).toEqual([{ name: "name", kind: "text", required: false, mine: true, encrypted: false }]);
  });

  it("names the Apps that use a type, with the fields they read, and the pipelines that touch it, own and through a use", () => {
    const [bill, vendor] = view.apps[0].types;
    expect(bill.usedBy).toEqual([{ appId: "a-papers", app: "Papers", use: "bill", fields: ["number", "amount"] }]);
    expect(bill.pipelines).toEqual([
      { pipelineId: "p-import", name: "Bills · Import", appId: "a-bills", app: "Bills", how: ["writes"] },
      { pipelineId: "p-remind", name: "Bills · Remind", appId: "a-bills", app: "Bills", how: ["watches"] },
      { pipelineId: "p-report", name: "Papers · Report", appId: "a-papers", app: "Papers", how: ["reads"], use: "bill" },
    ]);
    expect(vendor.usedBy).toEqual([]);
    expect(vendor.pipelines.map((p) => [p.pipelineId, p.how])).toEqual([["p-remind", ["reads"]]]);
    // Papers' own type: its own pipeline writes it; a use isn't one of its types.
    expect(view.apps[1].types.map((t) => [t.type, t.pipelines.map((p) => [p.pipelineId, p.how])])).toEqual([
      [
        "paper",
        [
          ["p-report", ["writes"]],
          ["p-tag", ["writes"]],
        ],
      ],
    ]);
  });

  it("counts a pipeline once for several ways, in the order reads, writes, watches", () => {
    const both = pipeline("p-both", "a-bills", "Bills · Both", { on: "entity.changed", type: "bill" }, [
      ["data.save", { type: "bill" }],
      ["data.read", { type: "bill" }],
    ]);
    const [bill] = dataTypesOf([bills], [], [], [both]).apps[0].types;
    expect(bill.pipelines).toEqual([
      { pipelineId: "p-both", name: "Bills · Both", appId: "a-bills", app: "Bills", how: ["reads", "writes", "watches"] },
    ]);
  });

  it("leaves out a use whose App isn't listed (gone, or not mine)", () => {
    const gone = { appId: "a-gone", name: "bill", sourceAppId: "a-bills", sourceType: "bill" };
    const reads = pipeline("p-gone", "a-gone", "Gone · Read", "manual", [["data.read", { type: "bill" }]]);
    const [bill] = dataTypesOf([bills], [], [gone], [reads]).apps[0].types;
    expect(bill.usedBy).toEqual([]);
    // Nor its pipelines.
    expect(bill.pipelines).toEqual([]);
  });

  it("orders types by title, not as written, and pipelines by App, then name", () => {
    const zoo = app(
      "a-zoo",
      "Zoo",
      `title: Zoo
types:
  bee:
    title: Zebra
    key: id
    fields: { id: { type: text } }
  cat:
    title: Ant
    key: id
    fields: { id: { type: text } }
pages:
  - list: bee
`,
    );
    const later = pipeline("p-2", "a-zoo", "Zoo · Watch", "manual", [["data.read", { type: "cat" }]]);
    const earlier = pipeline("p-1", "a-zoo", "Zoo · Count", "manual", [["data.read", { type: "cat" }]]);
    const [ant, zebra] = dataTypesOf([zoo], [], [], [later, earlier]).apps[0].types;
    expect([ant.type, zebra.type]).toEqual(["cat", "bee"]);
    expect(ant.pipelines.map((p) => p.name)).toEqual(["Zoo · Count", "Zoo · Watch"]);
  });
});
