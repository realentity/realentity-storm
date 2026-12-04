import type { ReferenceQuestionView } from "@realentity/storm-shared";
import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { bindingsFor, choicesOf, keyOf, NOTHING_PICKED, referenceConflictOf, withAnswers } from "./reference-conflict";

// M72-T10 (references by id): what a save asks first, shown as a selector each
const appQuestion: ReferenceQuestionView = {
  reference: "app",
  text: "Library",
  held: { id: "a-shelf", name: "Shelf" },
  match: { id: "a-library", name: "Library" },
};
const renamed: ReferenceQuestionView = {
  reference: "pipeline",
  text: "Jobs",
  held: { id: "p-old", name: "Jobs daily" },
  match: { id: "p-jobs", name: "Jobs" },
};
const boundToNone: ReferenceQuestionView = { reference: "pipeline", text: "Weekly digest", held: null, match: { id: "p-digest", name: "Weekly digest" } };

describe("referenceConflictOf", () => {
  it("reads the questions of a 409 that asks, and nothing else", () => {
    const body = { message: "asked", questions: [renamed] };
    expect(referenceConflictOf(new ApiError(409, "asked", [], body))).toEqual({ message: "asked", questions: [renamed] });
    expect(referenceConflictOf(new ApiError(409, "taken", [], { message: "taken" }))).toBeNull();
    expect(referenceConflictOf(new ApiError(409, "none", [], { questions: [] }))).toBeNull();
    expect(referenceConflictOf(new ApiError(400, "asked", [], body))).toBeNull();
    expect(referenceConflictOf(new Error("asked"))).toBeNull();
  });
});

describe("choicesOf", () => {
  it("offers the one held, the one of that name now, and none", () => {
    expect(choicesOf(appQuestion)).toEqual([
      { value: "a-shelf", label: '"Shelf", the App it is in' },
      { value: "a-library", label: '"Library", the App of that name' },
      { value: null, label: "No App" },
    ]);
    expect(choicesOf(renamed).map((c) => c.value)).toEqual(["p-old", "p-jobs", null]);
    expect(choicesOf(boundToNone)).toEqual([
      { value: "p-digest", label: '"Weekly digest", the pipeline of that name' },
      { value: null, label: "No pipeline: it starts none until one is chosen" },
    ]);
  });

  it("offers one held that has the name only once", () => {
    const same = { ...renamed, match: renamed.held };
    expect(choicesOf(same).map((c) => c.value)).toEqual(["p-old", null]);
  });
});

describe("what was picked", () => {
  it("the answers by id, under the App or the name in the text, added to what was picked before", () => {
    const answers = { [keyOf(appQuestion)]: null, [keyOf(renamed)]: "p-jobs", [keyOf(boundToNone)]: null };
    expect(withAnswers({ pipelines: { Later: "p-later" } }, [appQuestion, renamed, boundToNone], answers)).toEqual({
      app: { text: "Library", id: null },
      pipelines: { Later: "p-later", Jobs: "p-jobs", "Weekly digest": null },
    });
  });

  it("leaves out what wasn't answered, and keeps what was picked before", () => {
    const before = { app: { text: "Shelf", id: "a-shelf" }, pipelines: { Jobs: "p-old" } };
    expect(withAnswers(before, [renamed], {})).toEqual(before);
    expect(withAnswers(before, [renamed], {}).pipelines).not.toBe(before.pipelines);
  });

  it("goes with a save as bindings: the App only while the text names the App it was picked for", () => {
    const picked = { app: { text: "Library", id: "a-library" }, pipelines: { Jobs: "p-jobs" } };
    expect(bindingsFor(picked, "Library")).toEqual({ app: "a-library", pipelines: { Jobs: "p-jobs" } });
    expect(bindingsFor(picked, "Shelf")).toEqual({ pipelines: { Jobs: "p-jobs" } });
    expect(bindingsFor({ app: { text: null, id: null }, pipelines: {} }, null)).toEqual({ app: null });
    expect(bindingsFor({ app: { text: null, id: null }, pipelines: {} }, "Shelf")).toBeUndefined();
    expect(bindingsFor(NOTHING_PICKED, "Shelf")).toBeUndefined();
  });
});
