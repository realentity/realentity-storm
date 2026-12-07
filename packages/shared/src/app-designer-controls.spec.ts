import { removeField, removeType, renameField, renameType, setField } from "./app-designer";
import { setPageProperty } from "./app-page-designer";
import { checkAppSource } from "./app-source";

// M65-T6: the designer's edits of a list field's options, a page's sources and its controls.
const SOURCE = `title: Notes
types:
  memo:
    key: id
    titleField: title
    mine: true
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      tags: { type: list, of: text }
      kind: { type: enum, values: [idea, note] }
  task:
    key: id
    titleField: title
    mine: true
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      due: { type: date }
pages:
  - list: memo
    columns: [title, { field: tags, control: chips }]
    sources:
      tags: { from: memo, distinct: tags }
      days: { from: memo, distinct: "@firstSeen", by: day }
      open: { from: task, where: [{ field: due, op: lt, value: "2026-12-01" }], sort: due, display: title }
    controls:
      - { control: chips, source: tags, filters: tags, multiple: true }
      - { control: calendar, source: days, filters: "@firstSeen" }
      - { control: buttons, filters: kind }
`;

const valid = (source: string) => {
  const { definition, errors } = checkAppSource(source);
  expect(errors).toEqual([]);
  return definition!;
};

describe("the designer's controls (M65-T6)", () => {
  it("sets what a list holds; a list of text's options only when not their defaults", () => {
    valid(SOURCE);
    const notUnique = setField(SOURCE, "memo", "tags", { unique: false, caseSensitive: true });
    expect(notUnique).toContain("tags: { type: list, of: text, unique: false, caseSensitive: true }");
    expect(setField(notUnique, "memo", "tags", { unique: true, caseSensitive: false })).toContain("tags: { type: list, of: text }");
    // Another kind, or a list of something else: the options go with it.
    expect(setField(notUnique, "memo", "tags", { of: undefined })).toContain("tags: { type: list }");
    expect(setField(notUnique, "memo", "tags", { type: "text" })).toContain("tags: { type: text }");
    const refs = setField(SOURCE, "memo", "tags", { of: "ref", to: "task" });
    expect(refs).toContain("tags: { type: list, of: ref, to: task }");
    expect(setField(refs, "memo", "tags", { of: "text" })).toContain("tags: { type: list, of: text }");
  });

  it("writes sources and controls a line each", () => {
    const edited = setPageProperty(SOURCE, "list", "task", "sources", { dueDays: { from: "task", distinct: "due", by: "day" } });
    const both = setPageProperty(edited, "list", "task", "controls", [{ control: "calendar", source: "dueDays", filters: "due" }]);
    expect(both).toContain(`  - list: task
    sources:
      dueDays: { from: task, distinct: due, by: day }
    controls:
      - { control: calendar, source: dueDays, filters: due }
`);
    valid(both);
  });

  it("renames a field in its controls and in the sources that read its type, on any page", () => {
    const renamed = renameField(renameField(SOURCE, "memo", "tags", "labels"), "task", "due", "due_on");
    expect(renamed).toContain("tags: { from: memo, distinct: labels }");
    expect(renamed).toContain("- { control: chips, source: tags, filters: labels, multiple: true }");
    expect(renamed).toMatch(/open: \{ from: task, where: \[\s*\{ field: due_on, op: lt, value: "2026-12-01" \}\s*\], sort: due_on, display: title \}/);
    valid(renamed);
  });

  it("removes a field's control and the sources counting it; its other mentions in a source", () => {
    const removed = removeField(SOURCE, "memo", "tags");
    expect(removed).not.toContain("distinct: tags");
    expect(removed).not.toContain("filters: tags");
    expect(removed).toContain("- { control: calendar, source: days, filters: \"@firstSeen\" }");
    valid(removed);
    const noDue = removeField(SOURCE, "task", "due");
    expect(noDue).toContain("open: { from: task, display: title }");
    valid(noDue);
    // A source gone: its control picks from its own values.
    const noKind = removeField(SOURCE, "memo", "kind");
    expect(noKind).not.toContain("filters: kind");
  });

  it("renames a type in the sources reading it; a type removed takes its sources, the controls keep their own values", () => {
    expect(renameType(SOURCE, "task", "todo")).toContain("open: { from: todo,");
    const removed = removeType(SOURCE, "task");
    expect(removed).not.toContain("open:");
    valid(removed);
    const daysGone = setPageProperty(SOURCE, "list", "memo", "sources", { tags: { from: "memo", distinct: "tags" } });
    // The page now names a source it doesn't have: the check says so.
    expect(checkAppSource(daysGone).errors.map((e) => e.message)).toEqual([expect.stringContaining('there is no source "days"')]);
  });
});
