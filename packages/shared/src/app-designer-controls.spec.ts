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
});
