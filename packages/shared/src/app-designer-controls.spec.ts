import { controlFaces } from "./app";
import { removeField, removeType, renameField, renameType, setField } from "./app-designer";
import { checkAppSource } from "./app-source";

// M65-T6: the designer's edits of a list field's options; M76: of a field's control and the selects reading a type.
const SOURCE = `title: Notes
types:
  memo:
    key: id
    titleField: title
    mine: true
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      tags: { type: list, of: text, control: chips }
      kind: { type: enum, values: [idea, note], control: buttons }
      task: { type: ref, to: task, control: { select: { where: [{ field: due, op: lt, value: "2026-12-01" }], sort: due, display: title } } }
      topic: { type: text, control: { select: { from: task, value: title, display: title } } }
  task:
    key: id
    titleField: title
    mine: true
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      due: { type: date, control: calendar }
pages:
  - list: memo
    columns: [title, tags]
    filters: [tags, kind, { "@firstSeen": calendar }]
`;

const valid = (source: string) => {
  const { definition, errors } = checkAppSource(source);
  expect(errors).toEqual([]);
  return definition!;
};

describe("the designer's controls (M65-T6, M76)", () => {
  it("sets what a list holds; a list of text's options only when not their defaults", () => {
    valid(SOURCE);
    const plain = SOURCE.replace("tags: { type: list, of: text, control: chips }", "tags: { type: list, of: text }");
    const notUnique = setField(plain, "memo", "tags", { unique: false, caseSensitive: true });
    expect(notUnique).toContain("tags: { type: list, of: text, unique: false, caseSensitive: true }");
    expect(setField(notUnique, "memo", "tags", { unique: true, caseSensitive: false })).toContain("tags: { type: list, of: text }");
    // Another kind, or a list of something else: the options go with it.
    expect(setField(notUnique, "memo", "tags", { of: undefined })).toContain("tags: { type: list }");
    expect(setField(notUnique, "memo", "tags", { type: "text" })).toContain("tags: { type: text }");
  });

  it("renames a field in the selects that read its type, on any field; a filter by it too", () => {
    const renamed = renameField(renameField(SOURCE, "task", "due", "due_on"), "task", "title", "name");
    expect(renamed).toMatch(/task: \{ type: ref, to: task, control: \{ select: \{ where: \[\s*\{ field: due_on, op: lt, value: "2026-12-01" \}\s*\], sort: due_on, display: name \} \} \}/);
    expect(renamed).toContain("topic: { type: text, control: { select: { from: task, value: name, display: name } } }");
    expect(renameField(SOURCE, "memo", "kind", "sort")).toContain('filters: [tags, sort, { "@firstSeen": calendar }]');
    valid(renamed);
  });

  it("removes a field from the selects reading its type, and from the filters", () => {
    const noDue = removeField(SOURCE, "task", "due");
    expect(noDue).toContain("task: { type: ref, to: task, control: { select: { display: title } } }");
    valid(noDue);
    const noTags = removeField(SOURCE, "memo", "tags");
    expect(noTags).toContain('filters: [kind, { "@firstSeen": calendar }]');
    valid(noTags);
  });

  it("renames a type in the selects reading it; a type removed takes their controls, back to their kinds' defaults", () => {
    expect(renameType(SOURCE, "task", "todo")).toContain("topic: { type: text, control: { select: { from: todo, value: title, display: title } } }");
    const removed = removeType(SOURCE, "task");
    expect(removed).toContain("topic: { type: text }");
    expect(removed).not.toContain("select");
  });

  // M76-T5: the field's control picker.
  it("sets a field's control, inline; back to its default with null; one its kind hasn't goes with a change of kind", () => {
    const picked = setField(SOURCE, "task", "due", { control: null });
    expect(picked).toContain("due: { type: date }");
    expect(setField(picked, "task", "due", { control: "calendar" })).toContain("due: { type: date, control: calendar }");
    expect(setField(SOURCE, "memo", "topic", { control: null })).toContain("topic: { type: text }");
    const topic = setField(SOURCE, "memo", "title", { control: { select: { from: "task", display: "title" } } as never });
    expect(topic).toContain("title: { type: text, required: true, control: { select: { from: task, display: title } } }");
    valid(topic);
    // A kind changed: buttons fit a list of values, not a ref; chips go when the list takes values; encrypted: none.
    expect(setField(SOURCE, "memo", "kind", { type: "yesno" })).toContain("kind: { type: yesno }");
    expect(setField(SOURCE, "memo", "kind", { type: "list", of: "text" })).toContain("kind: { type: list, values: [idea, note], control: buttons, of: text }");
    expect(setField(SOURCE, "memo", "tags", { values: ["a", "b"] })).toContain("tags: { type: list, of: text, values: [a, b] }");
    expect(setField(SOURCE, "memo", "topic", { encrypted: true })).toContain("topic: { type: text, encrypted: true }");
    // A list of text's values: written, cleared when empty, gone when it holds refs.
    expect(setField(SOURCE, "memo", "tags", { values: [] })).toContain("tags: { type: list, of: text, control: chips }");
    expect(setField(setField(SOURCE, "memo", "tags", { values: ["a"] }), "memo", "tags", { of: "ref", to: "task" })).toContain("tags: { type: list, of: ref, to: task }");
    // Only what fits: a control its kind hasn't isn't written.
    expect(setField(SOURCE, "task", "title", { control: "switch" })).toContain("title: { type: text, required: true }");
  });

  it("says how a field is read, entered and filtered with each control", () => {
    expect(controlFaces({ type: "enum", values: ["a"] })).toEqual({ read: "a badge", enter: "a select", filter: "a dropdown" });
    expect(controlFaces({ type: "enum", values: ["a"], control: "buttons" })).toEqual({ read: "a badge", enter: "a row of buttons", filter: "buttons" });
    expect(controlFaces({ type: "yesno", control: "switch" }).enter).toBe("a switch");
    expect(controlFaces({ type: "date", control: "calendar" }).filter).toBe("a month calendar");
    expect(controlFaces({ type: "list", of: "text", control: "chips" })).toEqual({ read: "chips", enter: "a tag input", filter: "chips" });
    expect(controlFaces({ type: "list", of: "text" }).read).toBe("comma-separated");
    expect(controlFaces({ type: "list", of: "text", values: ["a"] }).enter).toBe("a checkbox each");
    expect(controlFaces({ type: "list", of: "text", values: ["a"], control: "buttons" }).enter).toBe("a toggle button each");
    expect(controlFaces({ type: "ref", control: { select: { limit: 200 } } }).enter).toBe("a select of its source");
    expect(controlFaces({ type: "list", of: "ref" }).enter).toBe("picks");
    expect(controlFaces({ type: "text", control: { select: { from: "task", limit: 200 } } }).filter).toBe("a dropdown of its source");
    expect(controlFaces({ type: "number" }).filter).toBe("not filtered");
  });
});
