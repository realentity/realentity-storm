import { sameName } from "./builder";

// M74-T2d: a part of the plan and what was built are the same by their title, whatever the case; a title said with its
// App's ("Reading list · Book feed") is another title
describe("a plan's part and what was built (M74-T2d)", () => {
  it("are the same by title, whatever the case or the spaces around it", () => {
    expect(sameName("Book feed", "book feed ")).toBe(true);
    expect(sameName("Book feed", "Release feed")).toBe(false);
  });

  it("are not the same when one says its App's title too", () => {
    expect(sameName("Reading list · Book feed", "Book feed")).toBe(false);
    expect(sameName("Book feed", "Reading list · Book feed")).toBe(false);
  });
});
