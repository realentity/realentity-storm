import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appTypes, createPrismaConnection, type KeptType, type PrismaConnection } from "@realentity/storm-db";
import { type AppDetailView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";

const APP = `title: Reading
types:
  book:
    key: isbn
    fields:
      isbn: { type: text, required: true }
      author: { type: text, label: Written by }
      notes: { type: longtext }
    stages:
      field: status
      initial: unread
      states: [unread, read, dropped]
      moves:
        - { from: unread, to: [read], by: [me] }
  shelf:
    key: name
    fields:
      name: { type: text, required: true }
`;

// M74-T4a: an App's types, fields and stages' states get ids, kept by each save
describe("the ids of an App's types, fields and states (M74-T4a)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findFirstOrThrow({ orderBy: { dateCreated: "asc" } })).userId;
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const create = async (source = APP) => ((await agent.post("/api/apps").send({ source }).expect(201)).body as AppDetailView).appId;
  const save = (appId: string, source: string) => agent.put(`/api/apps/${appId}`).send({ source }).expect(200);
  const kept = (appId: string) => appTypes.list(db.client, { userId }, { kind: "app", id: appId });
  const shape = (types: KeptType[]) =>
    types.map((t) => [t.acronym, t.title, t.fields.map((f) => [f.acronym, f.title]), t.states.map((s) => s.acronym)]);
  const ids = (types: KeptType[]): Record<string, string> =>
    Object.fromEntries(
      types.flatMap((t): [string, string][] => [
        [t.acronym, t.id],
        ...t.fields.map((f): [string, string] => [`${t.acronym}.${f.acronym}`, f.id]),
        ...t.states.map((s): [string, string] => [`${t.acronym}:${s.acronym}`, s.id]),
      ]),
    );

  it("gives each type, field and state of a new App an id, its acronym and its title", async () => {
    // Another App's are its own.
    await create(APP.replace("title: Reading", "title: Other").replace("  shelf:", "  box:"));
    const appId = await create();
    expect(shape(await kept(appId))).toEqual([
      // Each by acronym. The stage's field is one of its fields too (an enum of its states).
      ["book", "Book", [["author", "Written by"], ["isbn", "Isbn"], ["notes", "Notes"], ["status", "Status"]], ["dropped", "read", "unread"]],
      ["shelf", "Shelf", [["name", "Name"]], []],
    ]);
  });

  it("keeps the ids of what a save keeps, its titles as written now; one new gets one, one removed goes for good", async () => {
    const appId = await create();
    const before = ids(await kept(appId));

    // A title changed; a field and a state added; a field, a state and a type removed.
    await save(
      appId,
      APP.replace("label: Written by", "label: Author")
        .replace("      author:", "      year: { type: number }\n      author:")
        .replace("states: [unread, read, dropped]", "states: [unread, reading, read]")
        .replace(/ {2}shelf:[\s\S]*$/, "")
        .replace("      notes: { type: longtext }\n", ""),
    );
    const after = await kept(appId);
    expect(shape(after)).toEqual([["book", "Book", [["author", "Author"], ["isbn", "Isbn"], ["status", "Status"], ["year", "Year"]], ["read", "reading", "unread"]]]);
    const now = ids(after);
    for (const kept of ["book", "book.isbn", "book.author", "book:unread", "book:read"]) expect(now[kept]).toBe(before[kept]);
    expect(now["book.year"]).toBeDefined();
    expect(Object.values(before)).not.toContain(now["book.year"]);
    expect(now["book.notes"]).toBeUndefined();
    expect(await db.client.appField.count({ where: { fieldId: before["book.notes"] } })).toBe(0);
    expect(await db.client.appState.count({ where: { stateId: before["book:dropped"] } })).toBe(0);

    // Written again, the removed type is a new one.
    await save(appId, APP);
    const again = ids(await kept(appId));
    expect(again.shelf).toBeDefined();
    expect(again.shelf).not.toBe(before.shelf);
    expect(again["shelf.name"]).not.toBe(before["shelf.name"]);
    expect(again.book).toBe(before.book);
    expect(await db.client.appField.count({ where: { fieldId: before["shelf.name"] } })).toBe(0);
  });

  it("finds a type, a field or a state by id, by acronym in its scope, or by a title one has; never another user's", async () => {
    const appId = await create();
    const [book, shelf] = await kept(appId);
    const owner = { userId };
    expect((await appTypes.find(db.client, owner, { kind: "type", acronym: "book", scope: { appId } })).id).toBe(book.id);
    expect((await appTypes.find(db.client, owner, { kind: "type", title: "shelf", scope: { appId } })).id).toBe(shelf.id);
    expect((await appTypes.findField(db.client, owner, { kind: "field", title: "Written by", scope: { typeId: book.id } })).acronym).toBe("author");
    expect((await appTypes.findState(db.client, owner, { kind: "stage", acronym: "read", scope: { typeId: book.id } })).id).toBe(book.states[1].id);
    // Only in its scope; another user's is none.
    expect(await appTypes.tryFind(db.client, owner, { kind: "type", acronym: "book", scope: { appId: "00000000-0000-4000-8000-000000000000" } })).toBeNull();
    expect(await appTypes.tryFind(db.client, { userId: "00000000-0000-4000-8000-000000000001" }, { kind: "type", id: book.id })).toBeNull();
    await expect(appTypes.findField(db.client, owner, { kind: "field", acronym: "isbn", scope: { typeId: shelf.id } })).rejects.toThrow();
    const another = { userId: "00000000-0000-4000-8000-000000000001" };
    await expect(appTypes.findField(db.client, another, { kind: "field", id: book.fields[0].id })).rejects.toThrow();
    await expect(appTypes.findState(db.client, another, { kind: "stage", id: book.states[0].id })).rejects.toThrow();
  });

  it("refuses a title several have: never a pick", async () => {
    const appId = await create(APP.replace("author: { type: text, label: Written by }", "author: { type: text, label: Name }").replace("isbn: { type: text, required: true }", "isbn: { type: text, required: true, label: Name }"));
    const [book] = await kept(appId);
    await expect(appTypes.findField(db.client, { userId }, { kind: "field", title: "Name", scope: { typeId: book.id } })).rejects.toThrow(/More than one field titled "Name"/);
  });

  // M74-T4b1: a type's title, a field's label and a stage's titles are what is kept; without one, made from the acronym
  it("keeps a type's title, a field's label and a state's title, or ones made from their acronyms; retitled, the same ids", async () => {
    const titled = APP.replace("  book:\n    key: isbn", "  book:\n    title: Books read\n    key: isbn")
      .replace("      notes: { type: longtext }", "      page_count: { type: number }")
      .replace("      states: [unread, read, dropped]", "      states: [unread, read, dropped]\n      titles: { unread: To read }");
    const appId = await create(titled);
    const [book] = await kept(appId);
    expect([book.title, book.fields.find((f) => f.acronym === "page_count")?.title, book.states.map((s) => s.title)]).toEqual([
      "Books read",
      "Page count",
      ["Dropped", "Read", "To read"],
    ]);

    await save(appId, titled.replace("title: Books read", "title: My books").replace("{ unread: To read }", "{ unread: Not yet }"));
    const [again] = await kept(appId);
    expect([again.id, again.title, again.states[2].id, again.states[2].title]).toEqual([book.id, "My books", book.states[2].id, "Not yet"]);
  });

  it("the migration gives the saved Apps theirs as a save would", async () => {
    const appId = await create();
    const saved = shape(await kept(appId));
    // Its backfill, run again on the App as it is saved, without its rows.
    const sql = readFileSync(join(__dirname, "../../../packages/db/prisma/migrations/20270616000000_part_ids/migration.sql"), "utf8");
    const backfill = sql.slice(sql.indexOf("-- The saved Apps'")).split(";").map((s) => s.trim()).filter((s) => s.startsWith("INSERT") || s.includes("\nINSERT"));
    expect(backfill).toHaveLength(3);
    await db.client.appType.deleteMany({ where: { appId } });
    for (const statement of backfill) await db.client.$executeRawUnsafe(statement);
    const migrated = shape(await kept(appId));
    // Each type's fields and states by their acronyms, whatever order the database gives them in; titles as they were
    // then (a field's label, else its key: made from it since M74-T4b1).
    const acronyms = (types: ReturnType<typeof shape>) =>
      types.map(([a, , f, s]) => [a, (f as string[][]).map(([field]) => field).sort(), [...(s as string[])].sort()]).sort();
    expect(acronyms(migrated)).toEqual(acronyms(saved));
    expect(migrated.flatMap(([, , f]) => (f as string[][]).filter(([field]) => field === "author"))).toEqual([["author", "Written by"]]);
  });

  it("deletes them with their App", async () => {
    const appId = await create();
    await agent.delete(`/api/apps/${appId}`).expect(204);
    expect(await db.client.appType.count({ where: { appId } })).toBe(0);
    expect(await db.client.appField.count()).toBe(0);
    expect(await db.client.appState.count()).toBe(0);
  });
});
