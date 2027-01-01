import { readAppPackage } from "./app-package";
import { splitBundle } from "./bundle";
import { checkAppSource } from "./app-source";
import { exampleFiles } from "./example-files";
import { freeNames, freePipelineAcronyms, readExamples } from "./examples";

// M40-T1: the examples are the files in examples/apps, each saying what it needs
describe("the examples (M40-T1)", () => {
  const examples = readExamples(exampleFiles());

  it("lists each example, the starter first, each App a valid App", () => {
    expect(examples[0]).toMatchObject({ id: "releases-to-read", starter: true, needs: [] });
    expect(new Set(examples.map((e) => e.id)).size).toBe(examples.length);
    // Row 54: each in one of the examples' categories.
    for (const example of examples) expect([example.id, ["Money", "Home & life", "Work", "Business", "Publishing", "DevOps", "News & web"]]).toEqual([example.id, expect.arrayContaining([example.category])]);
    for (const example of examples) {
      const { documents, errors } = readAppPackage(example.text);
      expect(errors).toEqual([]);
      expect(checkAppSource(documents[0].source).errors).toEqual([]);
    }
  });

  it("gives a second install a free App title and acronym, and what refers to it as app/pipeline follows", () => {
    const text = `title: Shelf
types:
  Book:
    key: isbn
    fields:
      isbn: { type: text, required: true }
pages:
  - list: Book
    actions:
      - { label: Fetch, run: books_in }   # hourly
      - { label: Also, run: shelf/books_in }
---
title: Books in
app: shelf
acronym: books_in
steps:
  - id: later
    type: flow.later
    with: { pipeline: books_in, after: 1d }
---
title: After
acronym: after
trigger: { on: run.finished, pipeline: shelf/books_in }
steps:
  - id: note
    type: llm.generate
    with: { instruction: "shelf/books_in" }
`;
    const documents = splitBundle(text);
    expect(freeNames(documents, { apps: [] })).toEqual(documents.map((d) => d.source));

    const [app, books, after] = freeNames(documents, { apps: ["Shelf"], appAcronyms: ["shelf"] });
    // M74-T2c1: the App's title and acronym free ones, written in; its pipelines' `app:` with it; `name:` now `title:`.
    expect(app).toContain("title: Shelf 2\nacronym: shelf_2\n");
    // M74-T2c2: its pipelines keep their acronyms (the copy's): a bare reference stays; app/pipeline names the copy.
    expect(app).toContain("run: books_in }   # hourly");
    expect(app).toContain("run: shelf_2/books_in }");
    // M74-T2c3: its pipelines keep their titles: titles may repeat.
    expect(books).toContain("title: Books in\napp: shelf_2\nacronym: books_in\n");
    expect(books).toContain("pipeline: books_in,");
    // Its acronyms as written: freePipelineAcronyms makes them free.
    expect(after).toContain("title: After\nacronym: after\n");
    expect(after).toContain("pipeline: shelf_2/books_in }");
    // Text that only says it is left as it is.
    expect(after).toContain('instruction: "shelf/books_in"');
  });

  // M74-T2c2: a pipeline's acronym is free among all of the user's pipelines, and what names it follows
  it("gives a file's pipelines free acronyms, what names them following; one it replaces keeps its own", () => {
    const text = `title: Shelf
acronym: shelf
types:
  Book:
    key: isbn
    fields:
      isbn: { type: text, required: true }
pages:
  - list: Book
    actions:
      - { label: Fetch, run: fetch }
---
title: Fetch
app: shelf
acronym: fetch
steps: []
---
title: Tell me
acronym: tell
trigger: { on: run.finished, pipeline: shelf/fetch }
steps:
  - { id: later, type: flow.later, with: { pipeline: tell, after: 1d } }
`;
    const documents = splitBundle(text);
    expect(freePipelineAcronyms(documents, ["other"])).toEqual(documents.map((d) => d.source));

    const [app, fetch, tell] = freePipelineAcronyms(documents, ["fetch", "tell"]);
    expect(app).toContain("run: fetch_2 }");
    expect(fetch).toContain("acronym: fetch_2\n");
    expect(tell).toContain("acronym: tell_2\n");
    expect(tell).toContain("pipeline: shelf/fetch_2 }");
    expect(tell).toContain("pipeline: tell_2,");

    // Replacing the user's "fetch" of that App, it keeps that acronym, taken by it (M74-T2c3: by App and acronym).
    const [, kept] = freePipelineAcronyms(documents, ["fetch"], new Set(["shelf/fetch"]));
    expect(kept).toBe(documents[1].source);
  });

  // M74-T2c3: no two of a file share an acronym, though both ask for the one of the pipeline they replace
  it("keeps an acronym of the pipeline replaced for one of the file only", () => {
    const pipeline = (title: string) => `title: ${title}\napp: shelf\nacronym: fetch\nsteps: []\n`;
    const documents = splitBundle(`${pipeline("Fetch")}---\n${pipeline("Fetch again")}`);
    const [first, second] = freePipelineAcronyms(documents, ["fetch"], new Set(["shelf/fetch"]));
    expect(first).toBe(documents[0].source);
    expect(second).toContain("acronym: fetch_2\n");
  });

  // M74-T2c3: titles may repeat: a copy's pipelines keep theirs, the App's own title among them
  it("gives a copy's App a free title, never its pipelines", () => {
    const documents = splitBundle("title: Shelf\ntypes:\n  Book:\n    key: isbn\n    fields:\n      isbn: { type: text }\n---\ntitle: Shelf\napp: shelf\nsteps: []\n");
    const [app, pipeline] = freeNames(documents, { apps: ["Shelf"], appAcronyms: ["shelf"] });
    expect(app).toContain("title: Shelf 2\n");
    expect(pipeline).toContain("title: Shelf\napp: shelf_2\n");
  });

  // M74-T3: a copy's acronym is written in: the one chosen, else the free one (never one made from its new title)
  it("writes a copy's App's acronym in: the one the user chose, or the one free", () => {
    const documents = splitBundle("title: Shelf\ntypes:\n  Book:\n    key: isbn\n    fields:\n      isbn: { type: text }\n---\ntitle: Fetch\napp: shelf\nsteps: []\n");
    const [chosen, pipeline] = freeNames(documents, { apps: ["Shelf"], appAcronyms: ["shelf"] }, "my_shelf");
    expect(chosen).toContain("title: Shelf 2\nacronym: my_shelf\n");
    expect(pipeline).toContain("app: my_shelf\n");
    // Its title taken, its acronym not: the copy keeps that one.
    const [free] = freeNames(documents, { apps: ["Shelf"], appAcronyms: ["books"] });
    expect(free).toContain("title: Shelf 2\nacronym: shelf\n");
  });
});
