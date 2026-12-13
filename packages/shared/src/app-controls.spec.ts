import { AppDefinitionSchema, controlsFor, fieldValue, filterControlsOf, type AppDefinition } from "./app";
import { listPageOf, viewPageOf } from "./app-pages";

// M76: controls by field. A field's control (its kind's default, never written, else one of Storm's by acronym) is how it
// is read, entered and filtered wherever it is shown; pages say which fields, never how.
const FIELDS = {
  id: { type: "text", auto: true },
  title: { type: "text", required: true },
  tags: { type: "list", of: "text", control: "chips" },
  skills: { type: "list", of: "text", values: ["go", "rust", "sql"] },
  kind: { type: "enum", values: ["idea", "note"], control: "buttons" },
  pinned: { type: "yesno", control: "switch" },
  due: { type: "date", control: "calendar" },
  size: { type: "enum", values: ["s", "m", "l"] },
};
const types = (fields: Record<string, unknown> = {}) => ({
  memo: { key: "id", titleField: "title", mine: true, fields: { ...FIELDS, ...fields } },
  person: { key: "email", titleField: "name", fields: { email: { type: "email" }, name: { type: "text" }, active: { type: "yesno" }, team: { type: "text" } } },
});

const app = (pages: unknown[], fields: Record<string, unknown> = {}): AppDefinition =>
  AppDefinitionSchema.parse({ title: "Notes", icon: "bookmark", types: types(fields), pages });

const problems = (fields: Record<string, unknown>, page: Record<string, unknown> = {}): string[] => {
  const result = AppDefinitionSchema.safeParse({ title: "Notes", icon: "bookmark", types: types(fields), pages: [{ list: "memo", ...page }] });
  return result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

describe("controls by field (M76)", () => {
  it("offers each kind the controls it has; its default is never written", () => {
    expect(controlsFor({ type: "enum" })).toEqual(["buttons"]);
    expect(controlsFor({ type: "yesno" })).toEqual(["switch"]);
    expect(controlsFor({ type: "list", of: "text" })).toEqual(["chips"]);
    expect(controlsFor({ type: "list", of: "text", values: ["a"] })).toEqual(["buttons"]);
    expect(controlsFor({ type: "date" })).toEqual(["calendar"]);
    expect(controlsFor({ type: "datetime" })).toEqual(["calendar"]);
    expect(controlsFor({ type: "ref" })).toEqual(["select"]);
    expect(controlsFor({ type: "list", of: "ref" })).toEqual(["select"]);
    expect(controlsFor({ type: "text" })).toEqual(["select"]);
    expect(controlsFor({ type: "text", encrypted: true })).toEqual([]);
    expect(controlsFor({ type: "number" })).toEqual([]);
    expect(problems({})).toEqual([]);
  });

  it("refuses a control its kind hasn't, saying which it has", () => {
    expect(problems({ size: { type: "enum", values: ["s"], control: "chips" } })).toEqual([
      "types.memo.fields.size.control: a enum field takes buttons (or its default, written as nothing), not chips",
    ]);
    expect(problems({ skills: { type: "list", of: "text", values: ["go"], control: "chips" } })).toEqual([
      "types.memo.fields.skills.control: a list with values field takes buttons (or its default, written as nothing), not chips",
    ]);
    expect(problems({ title: { type: "text", required: true, control: "calendar" } })).toEqual([
      "types.memo.fields.title.control: a text field takes select (or its default, written as nothing), not calendar",
    ]);
    expect(problems({ count: { type: "number", control: "buttons" } })).toEqual(["types.memo.fields.count.control: a number field has only its default control: leave control out"]);
    expect(problems({ secret: { type: "text", encrypted: true, control: { select: { from: "person" } } } })).toEqual([
      "types.memo.fields.secret.control: a encrypted field has only its default control: leave control out",
    ]);
    expect(problems({ due: { type: "date", control: "dropdown" } })[0]).toMatch(/^types\.memo\.fields\.due\.control: /);
  });

  it("a list of text may have values: its items only those", () => {
    expect(problems({ count: { type: "number", values: ["1"] } })).toEqual(["types.memo.fields.count.values: only an enum or a list of text has values"]);
    const skills = { type: "list" as const, of: "text" as const, values: ["go", "rust"], required: false, mine: false };
    expect(fieldValue(skills, ["go", "rust"])).toEqual({ ok: true, value: ["go", "rust"] });
    expect(fieldValue(skills, ["go", "cobol"])).toEqual({ ok: false, problem: 'has "cobol", not one of go, rust' });
  });

  it("a select's source: a ref's own type, narrowed; a text field's other type, holding one of its fields", () => {
    const owner = (control: unknown) => ({ owner: { type: "ref", to: "person", control } });
    const team = (control: unknown) => ({ team_name: { type: "text", control } });
    expect(problems(owner({ select: { where: [{ field: "active", op: "eq", value: true }], sort: "name", display: "name" } }))).toEqual([]);
    expect(problems(team({ select: { from: "person", value: "team", display: "team" } }))).toEqual([]);
    expect(problems(owner({ select: { from: "memo" } }))).toEqual(["types.memo.fields.owner.control.select.from: a ref's choices are its own type's (person): leave from out"]);
    expect(problems(owner({ select: { value: "name" } }))).toEqual(["types.memo.fields.owner.control.select.value: a ref holds the data item it points at: value is for a text field"]);
    expect(problems(team({ select: {} }))).toEqual(["types.memo.fields.team_name.control.select: a text field's select says the type its choices are of: from: <type>"]);
    expect(problems(team({ select: { from: "nope" } }))).toEqual([
      'types.memo.fields.team_name.control.select.from: there is no type "nope" in this App (a source reads its own types and its uses)',
    ]);
    expect(problems(owner({ select: { sort: "salary" } }))).toEqual(['types.memo.fields.owner.control.select.sort: person has no field "salary"']);
  });

  it("refuses a page's own controls, sources and a column's control, saying where they are set now", () => {
    expect(problems({}, { columns: [{ field: "tags", control: "chips" }] })).toEqual([
      "pages.0.columns.0.control: no longer a page's: set the control on the field, in its type (tags: { type: list, of: text, control: chips })",
    ]);
    expect(problems({}, { sources: { tags: { from: "memo", distinct: "tags" } } })).toEqual([
      "pages.0.sources: no longer a page's: a filter's choices come from its field (its values, its days, or its control's select source)",
    ]);
    expect(problems({}, { controls: [{ control: "chips", filters: "tags" }] })).toEqual([
      "pages.0.controls: no longer a page's: filter by the field (filters: [tags]) and set its control on the field (control: chips, buttons or calendar)",
    ]);
  });

  it("filters a field once, of a kind a filter is; @firstSeen and @lastSeen alone say theirs", () => {
    expect(problems({}, { filters: ["tags", "kind", { "@firstSeen": "calendar" }, { "@lastSeen": "date" }] })).toEqual([]);
    expect(problems({}, { filters: ["kind", "kind"] })).toEqual(['pages.0.filters.1: "kind" is filtered already']);
    expect(problems({}, { filters: ["title"] })).toEqual([
      'pages.0.filters.0: a filter is an enum, a yes/no, a ref, a list, a date field or a text with a select: "title" is text',
    ]);
    expect(problems({ team_name: { type: "text", control: { select: { from: "person", value: "team" } } } }, { filters: ["team_name"] })).toEqual([]);
    expect(problems({}, { filters: [{ tags: "calendar" }] }).length).toBeGreaterThan(0);
  });

  // M76-T4: a related list filters by what a list does, each field drawn by its control.
  it("a related list's filters: what a list's are, once each, never encrypted; resolved with their sources", () => {
    const related = (filters: string[], fields: Record<string, unknown> = {}) => {
      const source = {
        title: "Notes",
        icon: "bookmark",
        types: { ...types({ project: { type: "ref", to: "project" }, ...fields }), project: { key: "id", fields: { id: { type: "text" } } } },
        pages: [{ view: "project", related: [{ type: "memo", by: "project", filters }] }],
      };
      const result = AppDefinitionSchema.safeParse(source);
      return result.success ? viewPageOf(result.data, "project").related[0] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    };
    const resolved = related(["tags", "skills", "due", "team_name"], { team_name: { type: "text", control: { select: { from: "person", value: "team" } } } });
    expect(Array.isArray(resolved) ? resolved : resolved.filters.map((f) => [f.field, f.control, f.multiple, f.source])).toEqual([
      ["tags", "chips", true, "filter0"],
      ["skills", "chips", true, null],
      ["due", "calendar", false, "filter2"],
      ["team_name", "dropdown", false, "filter3"],
    ]);
    expect(Array.isArray(resolved) ? resolved : resolved.sources).toEqual({
      filter0: { from: "memo", distinct: "tags" },
      filter2: { from: "memo", distinct: "due", by: "day" },
      filter3: { from: "person", id: "team", limit: 200 },
    });
    expect(related(["title", "kind", "kind", "secret"], { secret: { type: "text", encrypted: true } })).toEqual([
      'pages.0.related.0.filters.0: a filter is an enum, a yes/no, a ref, a list, a date field or a text with a select: "title" is text',
      'pages.0.related.0.filters.2: "kind" is filtered already',
      "pages.0.related.0.filters.3: memo.secret is encrypted: it can't be a filter",
    ]);
  });

  it("resolves a list's filters and columns by their fields' controls, the sources they read made by Storm", () => {
    const page = listPageOf(
      app(
        [{ list: "memo", columns: ["title", "tags", "skills", "kind"], filters: ["tags", "skills", "kind", "pinned", "due", "owner", { "@firstSeen": "calendar" }, "size"] }].map(
          (p) => ({ ...p, filters: p.filters.slice(0, 6) }),
        ),
        { owner: { type: "ref", to: "person", control: { select: { where: [{ field: "active", op: "eq", value: true }], sort: "name" } } } },
      ),
      "memo",
    );
    expect(page.columns.map((c) => [c.field, c.control])).toEqual([
      ["title", undefined],
      ["tags", "chips"],
      ["skills", "chips"],
      ["kind", undefined],
    ]);
    expect(page.filters.map((f) => [f.field, f.control, f.multiple, f.source, f.match])).toEqual([
      ["tags", "chips", true, "filter0", "contains"],
      ["skills", "chips", true, null, "contains"],
      ["kind", "buttons", false, null, "equals"],
      ["pinned", "buttons", false, null, "equals"],
      ["due", "calendar", false, "filter4", "day"],
      ["owner", "dropdown", false, "filter5", "equals"],
    ]);
    expect(page.filters.find((f) => f.field === "skills")?.values.map((v) => v.value)).toEqual(["go", "rust", "sql"]);
    expect(page.sources).toEqual({
      filter0: { from: "memo", distinct: "tags" },
      filter4: { from: "memo", distinct: "due", by: "day" },
      filter5: { from: "person", where: [{ field: "active", op: "eq", value: true }], sort: "name", limit: 200 },
    });
    expect(page.filters.filter((f) => f.caseless).map((f) => f.field)).toEqual(["tags", "skills"]);

    const seen = listPageOf(app([{ list: "memo", filters: [{ "@firstSeen": "calendar" }, "@lastSeen", "size"] }]), "memo");
    expect(seen.filters.map((f) => [f.field, f.control, f.source])).toEqual([
      ["@firstSeen", "calendar", "filter0"],
      ["@lastSeen", "date", null],
      ["size", "dropdown", null],
    ]);
    expect(seen.sources).toEqual({ filter0: { from: "memo", distinct: "@firstSeen", by: "day" } });
    // A text field's select: a dropdown of the other type's data items, each by the field it holds.
    const team = listPageOf(app([{ list: "memo", filters: ["team_name"] }], { team_name: { type: "text", control: { select: { from: "person", value: "team" } } } }), "memo");
    expect(team.filters.map((f) => [f.field, f.control, f.source])).toEqual([["team_name", "dropdown", "filter0"]]);
    expect(team.sources).toEqual({ filter0: { from: "person", id: "team", limit: 200 } });
  });

  it("by default: enum and yes/no fields filter a list, each by its control; a date's default a date input", () => {
    expect(filterControlsOf("date")[0]).toBe("date");
    const page = listPageOf(app([]), "memo");
    expect(page.filters.map((f) => [f.field, f.control])).toEqual([
      ["kind", "buttons"],
      ["pinned", "buttons"],
      ["size", "dropdown"],
    ]);
  });

  it("carries a field's control to the forms and views that show it", () => {
    const resolved = app([{ form: "memo", fields: ["title", "tags", "kind", "size"] }]);
    const form = listPageOf(resolved, "memo").create ?? [];
    expect(["title", "tags", "kind", "size"].map((name) => form.find((f) => f.field === name)?.control)).toEqual([undefined, "chips", "buttons", undefined]);
    const view = viewPageOf(app([{ view: "memo", fields: ["title", "tags", "skills"] }]), "memo");
    expect(view.sections.flatMap((s) => s.fields).map((c) => [c.field, c.control])).toEqual([
      ["title", undefined],
      ["tags", "chips"],
      ["skills", "chips"],
    ]);
    // M76-T2: a related list's columns, its own or its type's list's, and a list's group heading too.
    const project = { key: "id", fields: { id: { type: "text" } } };
    const withRelated = (columns?: string[]) =>
      viewPageOf(
        AppDefinitionSchema.parse({
          title: "Notes",
          icon: "bookmark",
          types: { ...types({ project: { type: "ref", to: "project" } }), project },
          pages: [{ list: "memo", columns: ["title", "skills"], group: { by: "tags" } }, { view: "project", related: [{ type: "memo", by: "project", ...(columns ? { columns } : {}) }] }],
        }),
        "project",
      ).related[0].columns.map((c) => [c.field, c.control]);
    expect(withRelated(["title", "tags"])).toEqual([
      ["title", undefined],
      ["tags", "chips"],
    ]);
    expect(withRelated()).toEqual([
      ["title", undefined],
      ["skills", "chips"],
    ]);
    const grouped = listPageOf(app([{ list: "memo", group: { by: "tags" } }]), "memo");
    expect(grouped.group?.by.control).toBe("chips");
  });
});
