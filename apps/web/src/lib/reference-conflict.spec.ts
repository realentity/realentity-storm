import type { ReferenceQuestionView } from "@realentity/storm-shared";
import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { bindingsOf, choicesOf, keyOf, referenceConflictOf } from "./reference-conflict";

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

describe("bindingsOf", () => {
  it("each answer by id, under the App or the name in the text, added to those given before", () => {
    const answers = { [keyOf(appQuestion)]: null, [keyOf(renamed)]: "p-jobs", [keyOf(boundToNone)]: null };
    expect(bindingsOf([appQuestion, renamed, boundToNone], answers, { pipelines: { Later: "p-later" } })).toEqual({
      app: null,
      pipelines: { Later: "p-later", Jobs: "p-jobs", "Weekly digest": null },
    });
  });

  it("leaves out what wasn't answered, and keeps what was given before", () => {
    const before = { app: "a-shelf", pipelines: { Jobs: "p-old" } };
    expect(bindingsOf([renamed], {}, before)).toEqual(before);
    expect(bindingsOf([renamed], {}, before).pipelines).not.toBe(before.pipelines);
  });
});
