import { describe, expect, it } from "vitest";
import { namedTrail } from "./page-title";

describe("an App page's breadcrumb", () => {
  it("names a page named as its App by its kind; other steps as they are", () => {
    // Memos' list: Home › Memos › List, not Home › Memos › Memos.
    expect(namedTrail("Memos", "list", [{ label: "Memos" }])).toEqual([{ label: "List" }]);
    // A memo's page: its list, still a link, then the memo.
    expect(namedTrail("Memos", "list", [{ label: "Memos", to: "/a/m/memo" }, { label: "Milk" }])).toEqual([
      { label: "List", to: "/a/m/memo" },
      { label: "Milk" },
    ]);
    expect(namedTrail("Tables", "report", [{ label: "Tables" }])).toEqual([{ label: "Report" }]);
    // A page with its own name: as it is. A data item named as the App: its name.
    expect(namedTrail("Server ops", "list", [{ label: "Monitors" }])).toEqual([{ label: "Monitors" }]);
    expect(namedTrail("Memos", "list", [{ label: "Memos", to: "/a/m/memo" }, { label: "Memos" }])).toEqual([
      { label: "List", to: "/a/m/memo" },
      { label: "Memos" },
    ]);
    expect(namedTrail("Memos", undefined, [{ label: "Memos" }])).toEqual([{ label: "Memos" }]);
  });
});
