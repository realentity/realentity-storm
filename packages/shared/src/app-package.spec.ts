import { parse } from "yaml";
import { isAppPackage, readAppPackage, toAppPackage } from "./app-package";
import { checkAppSource } from "./app-source";

const FILE = `# Books I keep
app:
  title: Shelf
  description: What I read
  icon: book
  setup:
    - { kind: telegram, label: "Telegram, for the news" }
  starter: true
types:
  Book:
    key: isbn           # one per edition
    fields:
      isbn: { type: text, required: true }
pages:
  - list: Book
    actions:
      - { label: Fetch, run: fetch }
      - { label: Elsewhere, run: Another pipeline }
pipelines:
  fetch:
    title: Books in
    steps:
      - id: later
        type: flow.later
        with: { pipeline: tell, after: 1d }
  tell:
    fullName: Tell me
    trigger: { on: run.finished, pipeline: fetch }
    steps:
      - { id: note, type: llm.generate, with: { instruction: "fetch" } }
`;

describe("an App with its pipelines in one file", () => {
  it("is told from a pipeline, an App and several documents", () => {
    expect(isAppPackage(FILE)).toBe(true);
    expect(isAppPackage("name: Books in\napp: Shelf\nsteps: []\n")).toBe(false);
    expect(isAppPackage("name: Shelf\ntypes: {}\n")).toBe(false);
    expect(isAppPackage(`${FILE}---\nname: Other\nsteps: []\n`)).toBe(false);
  });

  it("reads as the App and the pipelines Storm keeps, each key replaced by the pipeline's name", () => {
    const { documents, setup, errors } = readAppPackage(FILE);
    expect(errors).toEqual([]);
    expect(setup).toEqual([{ kind: "telegram", label: "Telegram, for the news" }]);
    expect(documents.map((d) => [d.kind, d.name])).toEqual([
      ["app", "Shelf"],
      ["pipeline", "Shelf · Books in"],
      ["pipeline", "Tell me"],
    ]);

    const [app, fetch, tell] = documents;
    expect(checkAppSource(app.source).errors).toEqual([]);
    expect(app.source).toContain("# Books I keep");
    expect(app.source).toContain("# one per edition");
    expect(app.source).not.toContain("setup");
    expect(app.source).toContain("run: Shelf · Books in");
    expect(app.source).toContain("run: Another pipeline");

    // M74-T2c1: the App's acronym written in (made from its title), and its pipelines' `app:`; a `fullName:` read as `fullTitle:`.
    expect(parse(app.source)).toMatchObject({ title: "Shelf", acronym: "shelf" });
    expect(parse(fetch.source)).toMatchObject({ title: "Shelf · Books in", app: "shelf", steps: [{ with: { pipeline: "Tell me" } }] });
    expect(parse(tell.source)).toMatchObject({ title: "Tell me", app: "shelf", trigger: { pipeline: "Shelf · Books in" } });
    // Text that only says the key is left as it is.
    expect(tell.source).toContain('instruction: "fetch"');
  });

  it("names a copy's pipelines after the copy", () => {
    const { documents } = readAppPackage(FILE, "Shelf 2");
    expect(documents.map((d) => d.name)).toEqual(["Shelf 2", "Shelf 2 · Books in", "Tell me"]);
    expect(documents[0].source).toContain("run: Shelf 2 · Books in");
    expect(parse(documents[0].source)).toMatchObject({ title: "Shelf 2", acronym: "shelf_2" });
    expect(parse(documents[1].source)).toMatchObject({ app: "shelf_2" });
    // M74-T2c1: an acronym given for the copy; `name:` read as the App's title.
    const copy = readAppPackage(FILE.replace("  title: Shelf\n", "  name: Shelf\n"), "Shelf", "my_shelf");
    expect(copy.acronym).toBe("my_shelf");
    expect(parse(copy.documents[0].source)).toMatchObject({ title: "Shelf", acronym: "my_shelf" });
    expect(parse(copy.documents[2].source)).toMatchObject({ app: "my_shelf" });
  });

  it("says what is wrong, on its line", () => {
    const { errors } = readAppPackage(FILE.replace("  fetch:\n", "  Fetch:\n"));
    expect(errors[0]).toMatchObject({ path: "pipelines.Fetch", line: 20 });
    expect(readAppPackage(FILE.replace("    title: Books in\n", "    title: Books in\n    app: other\n")).errors[0].message).toContain("leave out its app");
    expect(readAppPackage(FILE.replace("pipelines:\n", "extra: 1\npipelines:\n")).errors[0].path).toBe("");
  });

  it("is written back so that it reads as the same App and pipelines", () => {
    const { documents, setup } = readAppPackage(FILE);
    const written = toAppPackage(documents[0].source, documents.slice(1).map((d) => d.source), setup);
    expect(written).toContain("# Books I keep");
    expect(parse(written)).toMatchObject({
      app: { title: "Shelf", acronym: "shelf", icon: "book", setup: [{ kind: "telegram" }] },
      pages: [{ actions: [{ run: "booksIn" }, { run: "Another pipeline" }] }],
      pipelines: { booksIn: { title: "Books in", steps: [{ with: { pipeline: "tellMe" } }] }, tellMe: { fullTitle: "Tell me", trigger: { pipeline: "booksIn" } } },
    });

    const again = readAppPackage(written);
    expect(again.errors).toEqual([]);
    expect(again.documents.map((d) => parse(d.source) as unknown)).toEqual(documents.map((d) => parse(d.source) as unknown));
  });
});
