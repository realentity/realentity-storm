import { AppDefinitionSchema } from "./app";
import { categoriesInUse, categoryKey, groupByCategory } from "./app-category";

// Row 54: an App's category, the group it is shown in
describe("an App's category", () => {
  const apps = [
    { title: "Bills", category: "Money" },
    { title: "Car", category: "Home & life" },
    { title: "Lockbox", category: null },
    { title: "Prices", category: "  money " },
    { title: "Tables", category: "Other" },
    { title: "Tasks", category: "home & LIFE" },
    { title: "Trips", category: "" },
  ];

  it("groups by name, two spellings as one named by the first, none (or Other, or blank) last, each in the order given", () => {
    expect(groupByCategory(apps, (a) => a.category).map((g) => [g.category, g.items.map((a) => a.title)])).toEqual([
      ["Home & life", ["Car", "Tasks"]],
      ["Money", ["Bills", "Prices"]],
      [null, ["Lockbox", "Tables", "Trips"]],
    ]);
    expect(groupByCategory([], (a: { category: string }) => a.category)).toEqual([]);
  });

  it("matches trimmed and without case", () => {
    expect([categoryKey(" Money "), categoryKey("MONEY"), categoryKey("   "), categoryKey(undefined), categoryKey("other")]).toEqual([
      "money",
      "money",
      null,
      null,
      null,
    ]);
  });

  it("offers each category in use once, as first written, by name", () => {
    expect(categoriesInUse(apps.map((a) => a.category))).toEqual(["Home & life", "Money"]);
  });

  it("is free text in the App, trimmed, at most 40 characters, optional", () => {
    const app = (category?: string) => AppDefinitionSchema.safeParse({ title: "Shelf", ...(category === undefined ? {} : { category }) });
    expect(app(" Reading ").data?.category).toBe("Reading");
    expect(app().data?.category).toBeUndefined();
    expect(app("x".repeat(40)).success).toBe(true);
    expect(app("x".repeat(41)).success).toBe(false);
    expect(app("  ").success).toBe(false);
  });
});
