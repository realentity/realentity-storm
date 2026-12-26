import {
  ACRONYM_MAX,
  acronymFromTitle,
  acronymProblem,
  acronymTakenProblem,
  describeLookup,
  freeAcronym,
  isAcronym,
  isSignature,
  pathOf,
  readPath,
  resolveIn,
  sameTitle,
  StormLookupError,
  type StormIdentity,
  type StormLookup,
} from "./storm-signature";

// M74-T1: every resource by its signature (Id, or Acronym in its scope), found by a lookup that exactly one answers.
describe("acronyms", () => {
  it.each(["book", "reading_list", "book_feed_2", "a", "x_2024", "cv_main"])("%s is one", (text) => {
    expect(acronymProblem(text)).toBeNull();
    expect(isAcronym(text)).toBe(true);
  });

  it.each([
    ["", "can't be empty"],
    ["Book", "starts with a lowercase letter"],
    ["2books", "starts with a lowercase letter"],
    ["_book", "starts with a lowercase letter"],
    ["book-feed", "snake_case"],
    ["book feed", "snake_case"],
    ["book__feed", "snake_case"],
    ["book_", "snake_case"],
    ["book.feed", "snake_case"],
    ["kniga_é", "snake_case"],
    ["bookFeed", "snake_case"],
    ["a".repeat(ACRONYM_MAX + 1), "at most 64"],
  ])("%j isn't one: %s", (text, why) => {
    expect(acronymProblem(text)).toContain(why);
    expect(isAcronym(text)).toBe(false);
  });

  it("at most 64 characters, the 64th allowed", () => {
    expect(isAcronym("a".repeat(ACRONYM_MAX))).toBe(true);
  });

  it.each([
    ["Reading list", "reading_list"],
    ["  Book feed  ", "book_feed"],
    ["Jobs.bg / search", "jobs_bg_search"],
    ["CV (main)", "cv_main"],
    ["Café crème", "cafe_creme"],
    ["2024 taxes", "x_2024_taxes"],
    ["Bills — monthly", "bills_monthly"],
  ])("from the title %j: %s", (title, acronym) => {
    expect(acronymFromTitle(title)).toBe(acronym);
    expect(isAcronym(acronymFromTitle(title)!)).toBe(true);
  });

  it.each([
    ["Книги", "knigi"],
    ["Сметки за ток", "smetki_za_tok"],
    ["Щастие и жълти чушки", "shtastie_i_zhalti_chushki"],
    ["Юнак, ябълка, хайвер, цвете", "yunak_yabalka_hayver_tsvete"],
    ["България", "balgaria"],
    ["История на София", "istoria_na_sofia"],
    ["Ия и Мария", "ia_i_maria"],
    ["Иван-2", "ivan_2"],
    ["Книги 2024", "knigi_2024"],
    ["Ёлка, Ўзбек, Ђак", "yolka_uzbek_djak"],
  ])("Cyrillic transliterated (Bulgaria's official system): %j is %s", (title, acronym) => {
    expect(acronymFromTitle(title)).toBe(acronym);
  });

  it("a й written in two code points is still y", () => {
    expect(acronymFromTitle("Чай".normalize("NFD"))).toBe("chay");
  });

  it("none from a title without a letter or digit, and a long one cut to 64 without an _ at its end", () => {
    expect(acronymFromTitle("—  ·  !")).toBeNull();
    expect(acronymFromTitle("中文")).toBeNull();
    const long = acronymFromTitle(`${"a".repeat(63)} b`)!;
    expect(long).toBe("a".repeat(63));
    expect(isAcronym(long)).toBe(true);
  });

  it("a free one for a second install: _2, _3, cut so that it still fits", () => {
    expect(freeAcronym("reading_list", new Set())).toBe("reading_list");
    expect(freeAcronym("reading_list", new Set(["reading_list"]))).toBe("reading_list_2");
    expect(freeAcronym("reading_list", new Set(["reading_list", "reading_list_2"]))).toBe("reading_list_3");
    const long = "a".repeat(ACRONYM_MAX);
    const free = freeAcronym(long, new Set([long]));
    expect(free).toBe(`${"a".repeat(ACRONYM_MAX - 2)}_2`);
    expect(isAcronym(free)).toBe(true);
  });

  it("taken in its scope, or not an acronym: why it can't be added", () => {
    expect(acronymTakenProblem("book", new Set(["film"]))).toBeNull();
    expect(acronymTakenProblem("book", new Set(["book"]))).toBe('"book" is taken here: an acronym is unique in its scope');
    expect(acronymTakenProblem("Book", new Set())).toContain("lowercase");
  });
});

describe("paths", () => {
  it("name a part from outside its scope", () => {
    expect(pathOf("reading_list", "book", "author")).toBe("reading_list/book/author");
    expect(readPath("reading_list/book_feed")).toEqual({ ok: true, acronyms: ["reading_list", "book_feed"] });
    expect(readPath("book")).toEqual({ ok: true, acronyms: ["book"] });
  });

  it.each(["reading_list//book", "/book", "book/", "Reading list/book", "reading_list/book.author"])("%j isn't one", (path) => {
    expect(readPath(path)).toMatchObject({ ok: false, problem: expect.stringContaining(`"${path}"`) as unknown });
  });
});

describe("lookups", () => {
  const scope = { appId: "app-1" };
  const book: StormIdentity = { id: "id-book", acronym: "book", title: "Book" };
  const film: StormIdentity = { id: "id-film", acronym: "film", title: "Film" };
  const novel: StormIdentity = { id: "id-novel", acronym: "novel", title: "book" };
  const types = [book, film];

  it("by id, by acronym, or by a title that exactly one has", () => {
    expect(resolveIn({ kind: "type", id: "id-film" }, types)).toBe(film);
    expect(resolveIn({ kind: "type", acronym: "book", scope }, types)).toBe(book);
    expect(resolveIn({ kind: "type", title: "Film", scope }, types)).toBe(film);
  });

  it("a title as people read it: case, accents and spacing don't tell two apart", () => {
    expect(sameTitle("  Café   crème ", "cafe creme")).toBe(true);
    expect(sameTitle("Book", "Books")).toBe(false);
    expect(resolveIn({ kind: "type", title: " FILM ", scope }, types)).toBe(film);
  });

  it("an acronym is never matched by its title, nor a title by an acronym", () => {
    expect(() => resolveIn({ kind: "type", acronym: "Book", scope }, types)).toThrow(StormLookupError);
    expect(() => resolveIn({ kind: "type", title: "id-book", scope }, types)).toThrow("No type titled");
  });

  it("none is an error, saying what was asked", () => {
    const lookups: [StormLookup, string][] = [
      [{ kind: "type", id: "id-none" }, "No type id-none"],
      [{ kind: "type", acronym: "series", scope }, 'No type "series"'],
      [{ kind: "type", title: "Series", scope }, 'No type titled "Series"'],
    ];
    for (const [lookup, message] of lookups) {
      expect(() => resolveIn(lookup, types)).toThrow(message);
    }
  });

  it("several answering a title is an error naming them: never a pick", () => {
    const both = [book, film, novel];
    let error: unknown;
    try {
      resolveIn({ kind: "type", title: "BOOK", scope }, both);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(StormLookupError);
    expect(error).toMatchObject({ found: "several", candidates: [book, novel], message: 'More than one type titled "BOOK": "book", "novel"' });
    // By acronym, whatever order the resolver read them in: the same answer every time.
    expect(() => resolveIn({ kind: "type", title: "BOOK", scope }, [novel, film, book])).toThrow('More than one type titled "BOOK": "book", "novel"');
    const reversed = (() => {
      try {
        return resolveIn({ kind: "type", title: "BOOK", scope }, [novel, book]);
      } catch (e) {
        return e;
      }
    })();
    expect(reversed).toMatchObject({ candidates: [book, novel] });
  });

  it("several with one acronym or id (a resolver given another scope's too) is an error as well", () => {
    const twice = [book, { ...book, id: "id-book-2" }];
    expect(() => resolveIn({ kind: "type", acronym: "book", scope }, twice)).toThrow("More than one type");
    expect(() => resolveIn({ kind: "type", id: "id-book" }, [book, book])).toThrow("More than one type");
  });

  it("a signature names one by id or acronym; a title is only a lookup", () => {
    expect(isSignature({ kind: "app", id: "x" })).toBe(true);
    expect(isSignature({ kind: "app", acronym: "x", scope: { userId: "u" } })).toBe(true);
    expect(isSignature({ kind: "app", title: "X", scope: { userId: "u" } })).toBe(false);
    expect(describeLookup({ kind: "pipeline", acronym: "book_feed", scope: { appId: "a" } })).toBe('pipeline "book_feed"');
  });
});
