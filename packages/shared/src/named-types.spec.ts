import { namedTypes, type PipelineDefinition } from "./pipeline";

// M74-T5c: the types a pipeline names, whose ids its version holds
describe("namedTypes", () => {
  const steps = (...list: { type: string; with: Record<string, unknown> }[]) => list.map((s, i) => ({ id: `s${i}`, ...s })) as PipelineDefinition["steps"];

  it("takes an entity trigger's type and data.save's, data.read's, data.dedupe's and file.keep's, once each", () => {
    expect(
      namedTypes({
        trigger: { on: "entity.changed", type: "bill" },
        steps: steps(
          { type: "data.read", with: { type: "payee" } },
          { type: "data.save", with: { type: "bill", items: "{{x.items}}" } },
          { type: "data.dedupe", with: { items: "{{x.items}}", key: "url", againstType: "job" } },
          { type: "file.keep", with: { type: "invoice", field: "pdf" } },
        ),
      }),
    ).toEqual(["bill", "payee", "job", "invoice"]);
    expect(namedTypes({ trigger: { on: "entity.action", type: "job" }, steps: [] })).toEqual(["job"]);
  });

  it("leaves out what names no type: another step's type, a template, entity.action for any type, other triggers", () => {
    expect(
      namedTypes({
        trigger: { on: "entity.action" },
        steps: steps(
          { type: "data.save", with: { type: "{{trigger.type}}" } },
          { type: "llm.generate", with: { type: "bill" } },
          { type: "data.dedupe", with: { items: "{{x.items}}", key: "url" } },
        ),
      }),
    ).toEqual([]);
    expect(namedTypes({ trigger: "manual", steps: [] })).toEqual([]);
  });
});
