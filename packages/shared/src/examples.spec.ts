import { readAppPackage } from "./app-package";
import { splitBundle } from "./bundle";
import { checkAppSource } from "./app-source";
import { exampleFiles } from "./example-files";
import { freeNames, readExamples } from "./examples";

// M40-T1: the examples are the files in examples/apps, each saying what it needs
describe("the examples (M40-T1)", () => {
  const examples = readExamples(exampleFiles());

  it("lists each example, the starter first, each App a valid App", () => {
    expect(examples[0]).toMatchObject({ id: "releases-to-read", starter: true, needs: [] });
    expect(new Set(examples.map((e) => e.id)).size).toBe(examples.length);
    for (const example of examples) {
      const { documents, errors } = readAppPackage(example.text);
      expect(errors).toEqual([]);
      expect(checkAppSource(documents[0].source).errors).toEqual([]);
    }
  });

  it("gives a second install free names, and what refers to them follows", () => {
    const text = `name: Shelf
types:
  Book:
    key: isbn
    fields:
      isbn: { type: text, required: true }
pages:
  - list: Book
    actions:
      - { label: Fetch, run: Books in }   # hourly
---
name: Books in
app: shelf
acronym: books_in
steps:
  - id: later
    type: flow.later
    with: { pipeline: Books in, after: 1d }
---
name: After
trigger: { on: run.finished, pipeline: Books in }
steps:
  - id: note
    type: llm.generate
    with: { instruction: "Books in" }
`;
    const documents = splitBundle(text);
    expect(freeNames(documents, { apps: [], pipelines: [] })).toEqual(documents.map((d) => d.source));

    const [app, books, after] = freeNames(documents, { apps: ["Shelf"], pipelines: ["Books in", "Books in (2)"], appAcronyms: ["shelf"] });
    // M74-T2c1: the App's title and acronym free ones, written in; its pipelines' `app:` with it; `name:` now `title:`.
    expect(app).toContain("title: Shelf 2\nacronym: shelf_2\n");
    expect(app).toContain("run: Books in (3) } # hourly");
    expect(books).toContain("title: Books in (3)\napp: shelf_2\n");
    expect(books).toContain("pipeline: Books in (3)");
    expect(books).not.toContain("acronym:");
    expect(after).toContain("title: After\n");
    expect(after).toContain("pipeline: Books in (3) }");
    // Text that only says the name is left as it is.
    expect(after).toContain('instruction: "Books in"');
  });
});
