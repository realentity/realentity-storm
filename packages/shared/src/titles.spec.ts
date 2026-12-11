import { AppDefinitionSchema } from "./app";
import { appParts } from "./app-parts";
import { PipelineDefinitionSchema, shownPipeline } from "./pipeline";
import { titleFromAcronym } from "./storm-signature";

// M74-T2d: an App and a pipeline are written with title:, never name:; a pipeline is shown with its App's title
describe("titles (M74-T2d)", () => {
  const types = { note: { key: "id", fields: { id: { type: "text" } } } };

  it("reads an App's title from title:, and refuses name:", () => {
    expect(AppDefinitionSchema.parse({ title: "Notes", types }).title).toBe("Notes");
    expect(AppDefinitionSchema.safeParse({ name: "Notes", types }).success).toBe(false);
  });

  it("reads a pipeline's title from title:, and refuses name:", () => {
    const steps = [{ id: "fetch", type: "http.get", with: { url: "https://example.org" } }];
    expect(PipelineDefinitionSchema.parse({ title: "Fetch", steps }).title).toBe("Fetch");
    expect(PipelineDefinitionSchema.safeParse({ name: "Fetch", steps }).success).toBe(false);
  });

  it("shows a pipeline of an App under both titles, one of no App by its own", () => {
    expect(shownPipeline({ name: "Growth", app: { name: "Tables" } })).toBe("Tables · Growth");
    expect(shownPipeline({ name: "Growth", app: null })).toBe("Growth");
    // M77-T3c1: in a small App of its own, titled as it: once.
    expect(shownPipeline({ name: "Growth", app: { name: "Growth" } })).toBe("Growth");
    expect(shownPipeline({ name: "Growth" })).toBe("Growth");
  });
});

// M74-T4b1: a type's title and the field it is named by (titleField); a stage's states' titles; defaults from acronyms
describe("the titles of types, fields and states (M74-T4b1)", () => {
  const issues = (app: object) =>
    AppDefinitionSchema.safeParse(app).error?.issues.map((i) => `${i.path.join(".")}: ${i.message}`) ?? [];
  const BOOK = {
    key: "isbn",
    fields: { isbn: { type: "text", required: true }, name: { type: "text" }, due_date: { type: "date", label: "Due back" } },
  };
  const STAGES = { field: "status", initial: "to_read", states: ["to_read", "read"], moves: [{ from: "to_read", to: ["read"], by: ["me"] }] };

  it("makes a title from an acronym: its words, the first capitalised", () => {
    expect(titleFromAcronym("due_date")).toBe("Due date");
    expect(titleFromAcronym("dueDate")).toBe("Due date");
    expect(titleFromAcronym("Bill")).toBe("Bill");
    expect(titleFromAcronym("isbn13")).toBe("Isbn13");
  });

  it("reads a type's title and its titleField, one of its fields; a stage's titles, each of a state", () => {
    const parsed = AppDefinitionSchema.parse({
      title: "Shelf",
      types: { book: { ...BOOK, title: "Books I own", titleField: "name", stages: { ...STAGES, titles: { to_read: "On the pile" } } } },
    });
    expect(parsed.types.book).toMatchObject({ title: "Books I own", titleField: "name" });
    expect(parsed.types.book.stages?.titles).toEqual({ to_read: "On the pile" });

    expect(issues({ title: "Shelf", types: { book: { ...BOOK, titleField: "nope" } } })).toEqual(['types.book.titleField: "nope" is not one of the fields']);
    expect(issues({ title: "Shelf", types: { book: { ...BOOK, stages: { ...STAGES, titles: { lent: "Lent out" } } } } })).toEqual([
      'types.book.stages.titles.lent: "lent" is not one of the states',
    ]);
    // A title is one line, as an App's is.
    expect(issues({ title: "Shelf", types: { book: { ...BOOK, title: "Two\nlines" } } })).toEqual(["types.book.title: one line"]);
  });

  it("gives each part its title, else one made from its acronym", () => {
    const app = AppDefinitionSchema.parse({ title: "Shelf", types: { book: { ...BOOK, stages: { ...STAGES, titles: { read: "Done" } } } } });
    expect(appParts(app)).toEqual([
      {
        acronym: "book",
        title: "Book",
        fields: [
          { acronym: "isbn", title: "Isbn" },
          { acronym: "name", title: "Name" },
          { acronym: "due_date", title: "Due back" },
          { acronym: "status", title: "Status" },
        ],
        states: [
          { acronym: "to_read", title: "To read" },
          { acronym: "read", title: "Done" },
        ],
      },
    ]);
    const titled = AppDefinitionSchema.parse({ title: "Shelf", types: { book: { ...BOOK, title: "Books I own" } } });
    expect(appParts(titled)[0].title).toBe("Books I own");
  });
});
