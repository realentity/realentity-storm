import { type AppMenuItem } from "@realentity/storm-shared";
import { describe, expect, it } from "vitest";
import { squaresOf, SQUARES_UNPINNED } from "../components/AppSquares";
import { appUrl, systemAppAt } from "./app-menu";

const app = (name: string, more: Partial<AppMenuItem> = {}): AppMenuItem => ({
  appId: `id-${name}`,
  name,
  icon: "list",
  description: null,
  pages: [],
  nothingOn: false,
  pending: 0,
  pinned: false,
  opens: null,
  ...more,
});

// M77-T2b: Storm's own Apps in the launcher and the sidebar
describe("the launcher's Apps", () => {
  const topics = app("Topics", { opens: "/topics" });

  it("opens Storm's own at its page; the user's at its first page, else where it is managed", () => {
    expect(appUrl(topics)).toBe("/topics");
    expect(appUrl(app("Bills", { pages: [{ kind: "list", type: "bill", label: "Bills", icon: "list" }] }))).toBe("/a/id-Bills/bill");
    expect(appUrl(app("Bills"))).toBe("/apps/id-Bills");
  });

  it("knows Storm's own App by its page and the pages under it, never by a page that only starts alike", () => {
    const apps = [app("Bills"), topics];
    expect(systemAppAt(apps, "/topics")?.appId).toBe("id-Topics");
    expect(systemAppAt(apps, "/topics/42")?.appId).toBe("id-Topics");
    expect(systemAppAt(apps, "/topicsx")).toBeUndefined();
    expect(systemAppAt(apps, "/apps/id-Bills")).toBeUndefined();
  });

  it("makes squares of the user's Apps while few and none pinned; of Storm's own only when pinned", () => {
    const users = Array.from({ length: SQUARES_UNPINNED }, (_, i) => app(`App ${i}`));
    expect(squaresOf([...users, topics]).map((a) => a.name)).toEqual(users.map((a) => a.name));
    expect(squaresOf([...users, app("One more"), topics])).toEqual([]);
    const pinned = { ...topics, pinned: true };
    expect(squaresOf([...users, pinned])).toEqual([pinned]);
  });
});
