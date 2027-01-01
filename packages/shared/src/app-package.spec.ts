import { parse } from "yaml";
import { isAppPackage, readAppPackage, toAppPackage } from "./app-package";
import { checkAppSource } from "./app-source";

const FILE = `# Books I keep
app:
  title: Shelf
  description: What I read
  category: Reading
  icon: book
  setup:
    - { kind: telegram, label: "Telegram, for the news" }
  starter: true
types:
  book:
    key: isbn           # one per edition
    fields:
      isbn: { type: text, required: true }
pages:
  - list: book
    actions:
      - { label: Fetch, run: fetch }
      - { label: Elsewhere, run: other_app/another }
pipelines:
  fetch:
    title: Books in
    steps:
      - id: later
        type: flow.later
        with: { pipeline: tell-me, after: 1d }
  tell-me:
    title: Tell me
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

  it("reads as the App and the pipelines Storm keeps, each key their acronym", () => {
    const { documents, setup, errors } = readAppPackage(FILE);
    expect(errors).toEqual([]);
    expect(setup).toEqual([{ kind: "telegram", label: "Telegram, for the news" }]);
    expect(documents.map((d) => [d.kind, d.name])).toEqual([
      ["app", "Shelf"],
      // M74-T2c3: each under its own title.
      ["pipeline", "Books in"],
      ["pipeline", "Tell me"],
    ]);

    const [app, fetch, tell] = documents;
    expect(checkAppSource(app.source).errors).toEqual([]);
    expect(app.source).toContain("# Books I keep");
    expect(app.source).toContain("# one per edition");
    expect(app.source).not.toContain("setup");
    // M74-T2c2: what the file names a pipeline by is its key, as an acronym (tell-me: tell_me); another App's as it is.
    expect(app.source).toContain("run: fetch");
    expect(app.source).toContain("run: other_app/another");

    // M74-T2c1: the App's acronym written in (made from its title), and its pipelines' `app:`.
    expect(parse(app.source)).toMatchObject({ title: "Shelf", acronym: "shelf" });
    expect(parse(fetch.source)).toMatchObject({ title: "Books in", acronym: "fetch", app: "shelf", steps: [{ with: { pipeline: "tell_me" } }] });
    expect(parse(tell.source)).toMatchObject({ title: "Tell me", acronym: "tell_me", app: "shelf", trigger: { pipeline: "fetch" } });
    // An acronym written in the file is the pipeline's, and what refers to it by its key follows.
    const own = readAppPackage(FILE.replace("    title: Tell me\n", "    title: Tell me\n    acronym: tell\n")).documents;
    expect(parse(own[2].source)).toMatchObject({ acronym: "tell" });
    expect(parse(own[1].source)).toMatchObject({ steps: [{ with: { pipeline: "tell" } }] });
    // Text that only says the key is left as it is.
    expect(tell.source).toContain('instruction: "fetch"');
  });

  it("puts a copy's pipelines in the copy, under their own titles", () => {
    const { documents } = readAppPackage(FILE, "Shelf 2");
    expect(documents.map((d) => d.name)).toEqual(["Shelf 2", "Books in", "Tell me"]);
    // M74-T2c2: its pipelines are the copy's: what names them by acronym stays as it is.
    expect(documents[0].source).toContain("run: fetch");
    expect(parse(documents[0].source)).toMatchObject({ title: "Shelf 2", acronym: "shelf_2" });
    expect(parse(documents[1].source)).toMatchObject({ app: "shelf_2" });
    // M74-T2c1: an acronym given for the copy.
    const copy = readAppPackage(FILE, "Shelf", "my_shelf");
    // M74-T2d: `name:` is no title: the App and its pipelines say `title:`.
    expect(readAppPackage(FILE.replace("  title: Shelf\n", "  name: Shelf\n")).errors.length).toBeGreaterThan(0);
    expect(readAppPackage(FILE.replace("    title: Tell me\n", "    name: Tell me\n")).errors).toEqual([
      expect.objectContaining({ path: "pipelines.tell-me.title", message: "a pipeline has a title" }),
    ]);
    expect(copy.acronym).toBe("my_shelf");
    expect(parse(copy.documents[0].source)).toMatchObject({ title: "Shelf", acronym: "my_shelf" });
    expect(parse(copy.documents[2].source)).toMatchObject({ app: "my_shelf" });
  });

  it("says what is wrong, on its line", () => {
    const { errors } = readAppPackage(FILE.replace("  fetch:\n", "  Fetch:\n"));
    expect(errors[0]).toMatchObject({ path: "pipelines.Fetch", line: 21 });
    expect(readAppPackage(FILE.replace("    title: Books in\n", "    title: Books in\n    app: other\n")).errors[0].message).toContain("leave out its app");
    expect(readAppPackage(FILE.replace("pipelines:\n", "extra: 1\npipelines:\n")).errors[0].path).toBe("");
  });

  it("is written back so that it reads as the same App and pipelines", () => {
    const { documents, setup } = readAppPackage(FILE);
    const written = toAppPackage(documents[0].source, documents.slice(1).map((d) => d.source), setup);
    expect(written).toContain("# Books I keep");
    expect(parse(written)).toMatchObject({
      // Row 54: the category under app:, as the App's own.
      app: { title: "Shelf", acronym: "shelf", category: "Reading", icon: "book", setup: [{ kind: "telegram" }] },
      // M74-T2c2: keyed by their acronyms, which the keys say.
      pages: [{ actions: [{ run: "fetch" }, { run: "other_app/another" }] }],
      pipelines: { fetch: { title: "Books in", steps: [{ with: { pipeline: "tell_me" } }] }, tell_me: { title: "Tell me", trigger: { pipeline: "fetch" } } },
    });
    expect(written).not.toContain("acronym: fetch");

    const again = readAppPackage(written);
    expect(again.errors).toEqual([]);
    expect(again.documents.map((d) => parse(d.source) as unknown)).toEqual(documents.map((d) => parse(d.source) as unknown));
  });
});
