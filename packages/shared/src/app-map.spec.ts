import { exampleYaml } from "./example-files";
import { appMap, pipelineTypeUses, triggerLabel, type AppMapPipeline } from "./app-map";
import { checkAppSource } from "./app-source";
import { type CompiledDefinition } from "./pipeline";

const app = (file: string) => checkAppSource(exampleYaml(`apps/${file}`)).definition!;
const pipeline = (
  pipelineId: string,
  name: string,
  trigger: CompiledDefinition["trigger"],
  steps: [string, Record<string, unknown>?][],
  acronym = pipelineId,
): AppMapPipeline => ({
  pipelineId,
  name,
  acronym,
  enabled: true,
  definition: { trigger, steps: steps.map(([type, w], i) => ({ id: `s${i}`, type, with: w ?? {} })) },
});

// M37-T4: the map of an App: what starts its pipelines, what they write and read, its pages and their buttons
describe("an App's map (M37-T4)", () => {
  it("shows Tables: Table growth on a schedule writing a table, by its title; Count now on its list starting it", () => {
    // M74-T2c2: its list's button names it by its acronym.
    const growth = pipeline(
      "g",
      "Tables · Growth",
      { schedule: "0 * * * *", tz: "Europe/Sofia" },
      [["db.query"], ["data.save", { type: "table", items: "{{counts.items}}" }]],
      "table_growth",
    );
    const map = appMap(app("tables.yaml"), [growth], { table: 12 });
    expect(map.triggers).toEqual([{ id: "trigger:g", label: "on a schedule: 0 * * * *" }]);
    expect(map.types).toEqual([expect.objectContaining({ id: "type:table", label: "Table", entities: 12, detail: "12 kept" })]);
    expect(map.pages.map((p) => [p.id, p.label])).toEqual([
      ["list:table", "Tables"],
      ["view:table", "a Table"],
    ]);
    expect(map.edges).toEqual(
      expect.arrayContaining([
        { from: "trigger:g", to: "pipeline:g", kind: "starts" },
        { from: "pipeline:g", to: "type:table", kind: "writes" },
        { from: "list:table", to: "pipeline:g", kind: "starts", label: "Count now" },
        { from: "type:table", to: "list:table", kind: "shows" },
      ]),
    );
  });

  it("draws what data.save writes, changes watched and an entity's buttons", () => {
    const bills = app("bills.yaml");
    const save = pipeline("b", "Bills", "manual", [["data.save", { type: "bill" }]]);
    const remind = pipeline("r", "Remind", { on: "entity.changed", type: "bill", stage: "due" }, [["data.read", { type: "bill" }]]);
    const pay = pipeline("p", "Pay", { on: "entity.action", type: "bill" }, [["notify.telegram"]]);
    const map = appMap(bills, [save, remind, pay], {});
    expect(map.edges).toEqual(
      expect.arrayContaining([
        { from: "pipeline:b", to: "type:bill", kind: "writes" },
        { from: "type:bill", to: "pipeline:r", kind: "watches", label: "into due" },
        { from: "type:bill", to: "pipeline:r", kind: "reads" },
        { from: "view:bill", to: "pipeline:p", kind: "starts", label: "a button" },
      ]),
    );
    // Drawn as arrows, not as triggers.
    expect(map.triggers.map((t) => t.id)).toEqual(["trigger:b"]);
  });

  // M66-T4: another App's types it reads, by the App chosen for each, and what reads them
  it("draws each use by where it comes from: the pipelines reading it, a type's ref to it, a field's select of it", () => {
    const papers = app("papers.yaml");
    const report = pipeline("r", "Papers · Expense report", "manual", [["data.read", { type: "bill" }], ["data.read", { type: "paper" }]]);
    const map = appMap(papers, [report], {}, { bill: "Bills › Bill" });
    expect(map.uses).toEqual([{ id: "use:bill", use: "bill", label: "Bill", detail: "from Bills › Bill" }]);
    expect(map.edges).toEqual(expect.arrayContaining([{ from: "use:bill", to: "pipeline:r", kind: "reads" }]));
    expect(appMap(papers, [report], {}).uses).toEqual([{ id: "use:bill", use: "bill", label: "Bill", detail: "not chosen yet" }]);

    const expenses = checkAppSource(`title: Expenses
types:
  expense:
    key: id
    fields: { id: { type: text }, bill: { type: ref, to: bill } }
  payment:
    key: id
    fields: { id: { type: text }, issuer: { type: text, control: { select: { from: bill, value: issuer, display: issuer } } } }
uses:
  bill: { from: { app: bills, type: bill }, fields: [bill_key, issuer] }
pages:
  - list: expense
`).definition!;
    expect(appMap(expenses, [], {}).edges).toEqual(
      expect.arrayContaining([
        { from: "use:bill", to: "type:payment", kind: "reads", label: "a select" },
        { from: "use:bill", to: "type:expense", kind: "reads", label: "a ref" },
      ]),
    );
    // An App without uses: none.
    expect(appMap(app("tables.yaml"), [], {}).uses).toEqual([]);
  });

  // M68-T1: data.mapTo puts items onto a type: the pipeline writes it, as data.save does
  it("draws data.mapTo as writing its type; a type written by a template, or a step of no type, draws nothing", () => {
    const bills = app("bills.yaml");
    const mapped = pipeline("m", "Bills · Import", "manual", [["http.fetch"], ["data.mapTo", { type: "bill", items: "{{fetch.items}}" }]]);
    const templated = pipeline("t", "Bills · Any", "manual", [["data.save", { type: "{{trigger.type}}" }], ["data.read", { type: "bill" }]]);
    const map = appMap(bills, [mapped, templated], {});
    expect(map.edges.filter((e) => e.kind !== "starts" && (e.from.startsWith("pipeline:") || e.to.startsWith("pipeline:")))).toEqual([
      { from: "pipeline:m", to: "type:bill", kind: "writes" },
      { from: "type:bill", to: "pipeline:t", kind: "reads" },
    ]);
  });

  it("says how a pipeline touches each type it names, once each way", () => {
    const { definition } = pipeline("x", "X", { on: "entity.changed", type: "bill", field: "status" }, [
      ["data.read", { type: "bill" }],
      ["data.mapTo", { type: "paper" }],
      ["data.save", { type: "paper" }],
      ["data.save", { type: "{{item.type}}" }],
      ["data.dedupe", { againstType: "bill" }],
    ]);
    expect(pipelineTypeUses(definition)).toEqual([
      { type: "bill", how: "watches", label: "status" },
      { type: "bill", how: "reads" },
      { type: "paper", how: "writes" },
    ]);
    expect(pipelineTypeUses(pipeline("y", "Y", { on: "entity.changed", type: "bill" }, []).definition)).toEqual([{ type: "bill", how: "watches" }]);
  });

  it("says each trigger plainly", () => {
    expect(triggerLabel("manual")).toBe("by hand");
    expect(triggerLabel({ webhook: "token" })).toBe("a call from the Internet");
    expect(triggerLabel({ on: "run.finished", pipeline: "Fetch" })).toBe("after Fetch");
    expect(triggerLabel({ on: "entity.changed", type: "bill" })).toBeNull();
  });
});
