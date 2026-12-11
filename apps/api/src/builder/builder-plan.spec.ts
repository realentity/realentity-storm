import { BuilderPlanSchema } from "@realentity/storm-shared";
import { namesPart, plannedPart } from "./builder";

// M74-T7c: the plan names its parts by acronym, as the builder's tools do (M74-T7b): a title never names one.
describe("a plan's parts, by acronym (M74-T7c)", () => {
  const plan = BuilderPlanSchema.parse({
    summary: "Books.",
    app: { acronym: "reading_list", title: "Reading list", types: [{ acronym: "book", title: "Book", about: "one book", fields: [] }] },
    pipelines: [{ acronym: "book_feed", title: "Book feed", trigger: "every day", does: "reads new books" }],
    touches: [{ part: "reading_list/by_author", at: ["description"] }],
  });

  it("names a part by its acronym, not its title", () => {
    expect(namesPart("book_feed", "pipeline", "book_feed")).toBe(true);
    expect(namesPart(" book_feed ", "pipeline", "book_feed")).toBe(true);
    expect(namesPart("Book feed", "pipeline", "book_feed")).toBe(false);
    expect(namesPart("reading_list", "app", "reading_list")).toBe(true);
    expect(namesPart("Reading list", "app", "reading_list")).toBe(false);
  });

  it("names another App's pipeline as app/pipeline, by its App's acronym; never an App so", () => {
    expect(namesPart("reading_list/book_feed", "pipeline", "book_feed", "reading_list")).toBe(true);
    expect(namesPart("bills/book_feed", "pipeline", "book_feed", "reading_list")).toBe(false);
    expect(namesPart("reading_list/book_feed", "pipeline", "book_feed")).toBe(false);
    expect(namesPart("reading_list/reading_list", "app", "reading_list", "reading_list")).toBe(false);
  });

  it("has the parts it lists or touches, by acronym and kind", () => {
    expect(plannedPart(plan, "app", "reading_list")).toBe(true);
    expect(plannedPart(plan, "pipeline", "book_feed")).toBe(true);
    expect(plannedPart(plan, "pipeline", "by_author", "reading_list")).toBe(true);
    expect(plannedPart(plan, "pipeline", "by_author", "bills")).toBe(false);
    expect(plannedPart(plan, "pipeline", "reading_list")).toBe(false);
    expect(plannedPart(plan, "app", "book_feed")).toBe(false);
    expect(plannedPart({ ...plan, pipelines: [{ ...plan.pipelines[0], acronym: "new_books" }] }, "pipeline", "book_feed")).toBe(false);
  });

  it("is refused when a part is named by its title", () => {
    const titled = BuilderPlanSchema.safeParse({ summary: "Books.", pipelines: [{ acronym: "Book feed", title: "Book feed", trigger: "every day", does: "reads" }] });
    expect(titled.success).toBe(false);
  });
});
