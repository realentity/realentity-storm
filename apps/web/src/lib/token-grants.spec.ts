import { type AccessGrantChoiceView } from "@realentity/storm-shared";
import { describe, expect, it } from "vitest";
import { allState, draftGrants, draftSummary, findApps, fuzzyMatch, notReady, setRight, setRun, withRight, type GrantDraft } from "./token-grants";

const memos: AccessGrantChoiceView = {
  appId: "app-memos",
  name: "Memos",
  types: [
    { typeId: "t-memo", acronym: "memo", title: "Memo", mine: false },
    { typeId: "t-tag", acronym: "tag", title: "Tag", mine: true },
  ],
};
const jobs: AccessGrantChoiceView = { appId: "app-jobs", name: "Job Search", types: [{ typeId: "t-job", acronym: "job", title: "Job", mine: false }] };

describe("withRight", () => {
  it("ticks write with change my fields, and unticks change my fields with write", () => {
    expect(withRight({ read: false, write: false, changeMine: false }, "changeMine", true)).toEqual({ read: false, write: true, changeMine: true });
    expect(withRight({ read: true, write: true, changeMine: true }, "write", false)).toEqual({ read: true, write: false, changeMine: false });
    expect(withRight({ read: true, write: true, changeMine: true }, "read", false)).toEqual({ read: false, write: true, changeMine: true });
  });
});

describe("the All row", () => {
  it("ticks each type there is, and says on, mixed or off", () => {
    let draft: GrantDraft = {};
    expect(allState(draft, memos, "read")).toBe("off");
    draft = setRight(draft, memos, "t-memo", "read", true);
    expect(allState(draft, memos, "read")).toBe("mixed");
    draft = setRight(draft, memos, null, "read", true);
    expect(allState(draft, memos, "read")).toBe("on");
    expect(draft[memos.appId].types).toEqual({ "t-memo": { read: true, write: false, changeMine: false }, "t-tag": { read: true, write: false, changeMine: false } });
    draft = setRight(draft, memos, null, "read", false);
    expect(allState(draft, memos, "read")).toBe("off");
  });

  it("sends a grant per type, never one on no type with a right", () => {
    const draft = setRun(setRight({}, memos, null, "write", true), memos.appId, true);
    const grants = draftGrants(draft);
    expect(grants).toEqual([
      { appId: "app-memos", typeId: null, read: false, write: false, changeMine: false, run: true },
      { appId: "app-memos", typeId: "t-memo", read: false, write: true, changeMine: false, run: false },
      { appId: "app-memos", typeId: "t-tag", read: false, write: true, changeMine: false, run: false },
    ]);
    expect(grants.filter((g) => g.typeId === null).every((g) => !g.read && !g.write && !g.changeMine)).toBe(true);
  });

  it("leaves out types and Apps with nothing ticked", () => {
    const draft = setRight(setRight({}, memos, "t-memo", "read", true), memos, "t-memo", "read", false);
    expect(draftGrants(setRun(draft, jobs.appId, false))).toEqual([]);
  });
});

describe("the search", () => {
  it("finds by letters in order, case and spaces aside", () => {
    expect(fuzzyMatch("mms", "Memos")).toBe(true);
    expect(fuzzyMatch("job s", "Job Search")).toBe(true);
    expect(fuzzyMatch("smm", "Memos")).toBe(false);
    expect(fuzzyMatch("", "Memos")).toBe(true);
  });

  it("finds an App by its name or a type's title", () => {
    expect(findApps([memos, jobs], "")).toEqual([memos, jobs]);
    expect(findApps([memos, jobs], "jbs").map((c) => c.name)).toEqual(["Job Search"]);
    expect(findApps([memos, jobs], "tag").map((c) => c.name)).toEqual(["Memos"]);
    expect(findApps([memos, jobs], "zzz")).toEqual([]);
  });
});

describe("the summary", () => {
  it("says per App what it may do, types with the same rights together", () => {
    let draft = setRight({}, memos, null, "read", true);
    expect(draftSummary(draft, [memos, jobs])).toEqual(["Memos: every type: read"]);
    draft = setRight(draft, memos, "t-memo", "changeMine", true);
    draft = setRun(draft, jobs.appId, true);
    expect(draftSummary(draft, [memos, jobs])).toEqual(["Memos: Memo: read, write, change my fields · Tag: read", "Job Search: run its pipelines"]);
  });
});

describe("notReady", () => {
  it("says the first thing missing", () => {
    expect(notReady({ name: " ", taken: false, grants: 0, code: false })).toBe("Give it a name.");
    expect(notReady({ name: "a", taken: true, grants: 1, code: true })).toBe("You have a token with this name.");
    expect(notReady({ name: "a", taken: false, grants: 0, code: true })).toBe("Tick at least one right, or Design Apps.");
    expect(notReady({ name: "a", taken: false, grants: 1, code: false })).toBe("Enter the 6-digit code from your authenticator app.");
    expect(notReady({ name: "a", taken: false, grants: 1, code: true })).toBeNull();
  });
});
