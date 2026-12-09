import { randomUUID } from "node:crypto";
import { createPrismaConnection, documents, StormAcronymTakenError, type PrismaConnection } from "@realentity/storm-db";

// M74-T6b1, one way in: the resolver of documents keeps every read, list and write within the owner's, whatever the
// filters say; a write never reaches another user's. M74-T6b2: a document is its identity (acronym, title), its content
// its files.
describe("the resolver of documents: only the owner's (M74)", () => {
  let db: PrismaConnection;
  let mine: { userId: string };
  let theirs: { userId: string };

  beforeAll(async () => {
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    mine = { userId: (await db.client.user.create({ data: { email: `mine-${stamp}@storm.test` } })).userId };
    theirs = { userId: (await db.client.user.create({ data: { email: `theirs-${stamp}@storm.test` } })).userId };
  });

  afterEach(async () => {
    await db.client.user.deleteMany({ where: { userId: { in: [mine.userId, theirs.userId] } } });
  });

  afterAll(async () => {
    await db.close();
  });

  const fileData = (name: string) => ({ filename: `${name}.pdf`, mime: "application/pdf", size: 4, sha256: "0".repeat(64), path: `${randomUUID()}.pdf` });
  /** A file of the owner's document, as the api stores one (made directly, with the dates asked). */
  const file = (owner: { userId: string }, documentId: string, extra: { dateCreated?: Date; replacedAt?: Date } = {}) =>
    db.client.documentFile.create({ data: { ...fileData("cv"), documentId, userId: owner.userId, ...extra } });

  it("gets the owner's document by its id or its acronym, never another user's", async () => {
    const cv = await documents.create(db.client, mine, { title: "CV (main)" });
    const other = await documents.create(db.client, theirs, { title: "CV (main)" });
    expect((await documents.tryGet(db.client, mine, cv.documentId))?.documentId).toBe(cv.documentId);
    expect(await documents.tryGet(db.client, mine, other.documentId)).toBeNull();
    expect((await documents.byAcronym(db.client, mine, "cv_main"))?.documentId).toBe(cv.documentId);
    expect((await documents.byAcronym(db.client, theirs, "cv_main"))?.documentId).toBe(other.documentId);
    expect(await documents.byAcronym(db.client, mine, "letter")).toBeNull();
  });

  it("finds the user's documents of the acronyms asked, by id: none of another user's", async () => {
    const cv = await documents.create(db.client, mine, { title: "CV" });
    await documents.create(db.client, mine, { title: "Letter" });
    await documents.create(db.client, theirs, { title: "Profile" });
    expect(await documents.byAcronyms(db.client, mine, ["cv", "profile", "nothing"])).toEqual([{ documentId: cv.documentId, acronym: "cv" }]);
  });

  it("makes a new document's acronym from its title, free among the user's; one asked for as it is, refused when taken", async () => {
    expect((await documents.create(db.client, mine, { title: "CV (main)" })).acronym).toBe("cv_main");
    expect((await documents.create(db.client, mine, { title: "CV main" })).acronym).toBe("cv_main_2");
    // Another user's acronyms are not in the way.
    expect((await documents.create(db.client, theirs, { title: "CV (main)" })).acronym).toBe("cv_main");
    expect((await documents.create(db.client, mine, { title: "Anything" }, "company_profile")).acronym).toBe("company_profile");
    await expect(documents.create(db.client, mine, { title: "Again" }, "cv_main")).rejects.toThrow(StormAcronymTakenError);
    await expect(documents.create(db.client, mine, { title: "Bad" }, "CV-Main")).rejects.toThrow(StormAcronymTakenError);
    // Nothing from the data sets the id, the owner or the acronym.
    const made = await documents.create(db.client, mine, { title: "Letter", acronym: "x", userId: theirs.userId, documentId: randomUUID() } as never);
    expect(made).toMatchObject({ userId: mine.userId, acronym: "letter", title: "Letter" });
  });

  it("changes a title only, of the owner's document: never its acronym or another user's", async () => {
    const cv = await documents.create(db.client, mine, { title: "CV" });
    const other = await documents.create(db.client, theirs, { title: "CV" });
    expect(await documents.update(db.client, mine, cv.documentId, { title: "CV 2027", acronym: "changed" } as never)).toMatchObject({ title: "CV 2027", acronym: "cv" });
    await expect(documents.update(db.client, mine, other.documentId, { title: "Mine now" })).rejects.toThrow();
    expect(await db.client.document.findUniqueOrThrow({ where: { documentId: other.documentId } })).toMatchObject({ title: "CV" });
  });

  it("lists the owner's documents by title, each with its current file: the newest not replaced", async () => {
    const b = await documents.create(db.client, mine, { title: "B letter" });
    const a = await documents.create(db.client, mine, { title: "A cv" });
    const older = await file(mine, a.documentId, { dateCreated: new Date("2026-01-01T00:00:00Z") });
    const newer = await file(mine, a.documentId, { dateCreated: new Date("2026-02-01T00:00:00Z") });
    await file(mine, a.documentId, { dateCreated: new Date("2026-03-01T00:00:00Z"), replacedAt: new Date() });
    await documents.create(db.client, theirs, { title: "A other" });
    const listed = await documents.list(db.client, mine);
    expect(listed.map((d) => [d.documentId, d.file?.documentFileId ?? null])).toEqual([
      [a.documentId, newer.documentFileId],
      [b.documentId, null],
    ]);
    expect((await documents.files.current(db.client, mine, a.documentId))?.documentFileId).toBe(newer.documentFileId);
    await db.client.documentFile.update({ where: { documentFileId: newer.documentFileId }, data: { replacedAt: new Date() } });
    expect((await documents.files.current(db.client, mine, a.documentId))?.documentFileId).toBe(older.documentFileId);
    expect(await documents.files.current(db.client, theirs, a.documentId)).toBeNull();
  });

  it("gets the owner's file by its id, replaced or not, never another user's", async () => {
    const cv = await documents.create(db.client, mine, { title: "CV" });
    const other = await documents.create(db.client, theirs, { title: "CV" });
    const replaced = await file(mine, cv.documentId, { replacedAt: new Date() });
    const theirFile = await file(theirs, other.documentId);
    expect((await documents.files.tryGet(db.client, mine, replaced.documentFileId))?.documentFileId).toBe(replaced.documentFileId);
    expect(await documents.files.tryGet(db.client, mine, theirFile.documentFileId)).toBeNull();
  });

  it("creates a file of the owner's document under the id given; one of another user's document is refused", async () => {
    const cv = await documents.create(db.client, mine, { title: "CV" });
    const other = await documents.create(db.client, theirs, { title: "CV" });
    const documentFileId = randomUUID();
    const made = await documents.files.create(db.client, mine, cv.documentId, documentFileId, {
      ...fileData("cv"),
      userId: theirs.userId,
      documentId: other.documentId,
      documentFileId: randomUUID(),
    } as never);
    expect(made.files).toEqual([expect.objectContaining({ documentFileId, documentId: cv.documentId, userId: mine.userId })]);
    await expect(documents.files.create(db.client, mine, other.documentId, randomUUID(), fileData("cv"))).rejects.toThrow();
    expect(await db.client.documentFile.count({ where: { documentId: other.documentId } })).toBe(0);
  });

  it("replaces only the current file of the owner's document: not another document's, not another user's", async () => {
    const earlier = new Date("2026-01-01T00:00:00Z");
    const cv = await documents.create(db.client, mine, { title: "CV" });
    const letter = await documents.create(db.client, mine, { title: "Letter" });
    const other = await documents.create(db.client, theirs, { title: "CV" });
    const old = await file(mine, cv.documentId, { replacedAt: earlier });
    const current = await file(mine, cv.documentId);
    const letterFile = await file(mine, letter.documentId);
    const theirFile = await file(theirs, other.documentId);
    expect((await documents.files.replace(db.client, mine, cv.documentId)).count).toBe(1);
    expect((await documents.files.replace(db.client, mine, other.documentId)).count).toBe(0);
    const rows = await db.client.documentFile.findMany({
      where: { documentFileId: { in: [old.documentFileId, current.documentFileId, letterFile.documentFileId, theirFile.documentFileId] } },
    });
    const replacedAt = (id: string) => rows.find((r) => r.documentFileId === id)?.replacedAt;
    expect(replacedAt(current.documentFileId)).toBeInstanceOf(Date);
    expect(replacedAt(old.documentFileId)).toEqual(earlier);
    expect(replacedAt(letterFile.documentFileId)).toBeNull();
    expect(replacedAt(theirFile.documentFileId)).toBeNull();
    expect((await documents.files.replace(db.client, mine, cv.documentId)).count).toBe(0);
    // The document and its acronym stay.
    expect((await documents.byAcronym(db.client, mine, "cv"))?.documentId).toBe(cv.documentId);
  });
});
