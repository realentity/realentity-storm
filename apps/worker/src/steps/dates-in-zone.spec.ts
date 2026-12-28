import { readAppSource } from "@realentity/storm-shared";
import { exampleYaml } from "@realentity/storm-shared/example-files";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { testDay } from "@realentity/storm-testing";
import { MapStep } from "./map-alert-steps";

/** A data.map step's expression in one of an example App's pipelines. */
function expressionOf(file: string, pipeline: string, step: string): string {
  const app = readAppSource(exampleYaml(file));
  const result = new PipelineCompiler(defaultCatalog()).compileText(exampleYaml(`${pipeline}.yaml`), { app });
  if (!result.ok) throw new Error(result.errors.map((e) => e.message).join("\n"));
  return result.definition.steps.find((s) => s.id === step)!.with.expression as string;
}

/** That expression over an item, at a moment, in Sofia. */
async function mapped(expression: string, item: Record<string, unknown>, at: string): Promise<unknown[]> {
  const step = new MapStep(() => "Europe/Sofia", () => new Date(at));
  const { items } = (await step.execute(defaultCatalog().get("data.map")!.input.parse({ from: item, expression }))) as { items: unknown[] };
  return items;
}

// 0.8.0: a date ends at midnight in Storm's zone, not in UTC's (00:24 in Sofia is still the day before in UTC)
describe("dates in Storm's time zone", () => {
  const JUST_AFTER_MIDNIGHT = "2026-12-26T22:24:00Z"; // 00:24 on 27 December in Sofia

  it("Orders: a return date gone yesterday has no reminder; one ahead gets 09:00 three days before, or soon once past", async () => {
    const open = expressionOf("apps/orders.yaml", "return_window", "open");
    const delivered = { status: "delivered" };
    expect(await mapped(open, { ...delivered, return_by: "2026-12-26" }, JUST_AFTER_MIDNIGHT)).toEqual([]);
    expect(await mapped(open, { ...delivered, return_by: "2026-12-31" }, JUST_AFTER_MIDNIGHT)).toEqual([{ remindAt: "2026-12-28T09:00" }]);
    expect(await mapped(open, { ...delivered, return_by: "2026-12-27" }, JUST_AFTER_MIDNIGHT)).toEqual([{ remindAt: "2026-12-26T22:34:00.000Z" }]);
    // Three days before is today, and 09:00 there hasn't come yet: then.
    expect(await mapped(open, { ...delivered, return_by: "2026-12-30" }, JUST_AFTER_MIDNIGHT)).toEqual([{ remindAt: "2026-12-27T09:00" }]);
    expect(await mapped(open, { ...delivered, return_by: "2026-12-31", keep: true }, JUST_AFTER_MIDNIGHT)).toEqual([]);
  });

  it("Papers: a contract that ended yesterday has no reminder; one running gets 09:00 its notice and 14 days before", async () => {
    const open = expressionOf("apps/papers.yaml", "contract_watch", "open");
    const contract = { kind: "contract", notice_days: 30 };
    expect(await mapped(open, { ...contract, ends_on: "2026-12-26" }, JUST_AFTER_MIDNIGHT)).toEqual([]);
    expect(await mapped(open, { ...contract, ends_on: "2027-03-01" }, JUST_AFTER_MIDNIGHT)).toEqual([{ remindAt: "2027-01-16T09:00" }]);
    expect(await mapped(open, { ...contract, ends_on: "2026-12-27" }, JUST_AFTER_MIDNIGHT)).toEqual([{ remindAt: "2026-12-26T22:34:00.000Z" }]);
  });
});

// M79-T5: the tests' own dates, counted in calendar days: in the hour before midnight, 90 days on crosses the clocks
// going forward (2027-03-28) without landing a day late.
describe("the tests' days", () => {
  it("are calendar days from today in the tests' zone, across a change of the clocks", () => {
    const lateEvening = Date.parse("2026-12-28T21:26:00Z"); // 23:26 in Sofia
    expect([testDay(0, lateEvening), testDay(-1, lateEvening), testDay(90, lateEvening), testDay(46, lateEvening)]).toEqual([
      "2026-12-28",
      "2026-12-27",
      "2027-03-28",
      "2027-02-12",
    ]);
    // Just after midnight there it is the next day, though UTC's is still the 28th.
    expect(testDay(0, Date.parse("2026-12-28T22:30:00Z"))).toBe("2026-12-29");
  });
});
