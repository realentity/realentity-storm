import { randomUUID } from "node:crypto";
import { createPrismaConnection, documents, type PrismaConnection } from "@realentity/storm-db";

// M74-T6b1, one way in: the resolver of documents keeps every read, list and write within the owner's, whatever the
// filters say; a write never reaches another user's.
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

  const document = (owner: { userId: string }, name: string, extra: { dateCreated?: Date; replacedAt?: Date } = {}) => {
    const documentId = randomUUID();
    return documents.create(db.client, owner, documentId, {
      name,
      filename: `${name}.pdf`,
      mime: "application/pdf",
      size: 4,
      sha256: "0".repeat(64),
      path: `${documentId}.pdf`,
      ...extra,
    });
  };

  it("gets the owner's document by its id, replaced or not, never another user's", async () => {
    const cv = await document(mine, "cv-main", { replacedAt: new Date() });
    const other = await document(theirs, "cv-main");
    expect((await documents.tryGet(db.client, mine, cv.documentId))?.documentId).toBe(cv.documentId);
    expect(await documents.tryGet(db.client, mine, other.documentId)).toBeNull();
  });

  it("the current one of a name: the owner's, not replaced, the newest", async () => {
    const older = await document(mine, "cv-main", { dateCreated: new Date("2026-01-01T00:00:00Z") });
    const newer = await document(mine, "cv-main", { dateCreated: new Date("2026-02-01T00:00:00Z") });
    await document(mine, "cv-main", { dateCreated: new Date("2026-03-01T00:00:00Z"), replacedAt: new Date() });
    await document(mine, "cv-other", { dateCreated: new Date("2026-04-01T00:00:00Z") });
    await document(theirs, "cv-main", { dateCreated: new Date("2026-05-01T00:00:00Z") });
    await document(theirs, "letter");
    expect((await documents.current(db.client, mine, "cv-main"))?.documentId).toBe(newer.documentId);
    expect(await documents.current(db.client, mine, "letter")).toBeNull();
    await db.client.document.update({ where: { documentId: newer.documentId }, data: { replacedAt: new Date() } });
    expect((await documents.current(db.client, mine, "cv-main"))?.documentId).toBe(older.documentId);
  });

  it("lists only the owner's documents, with the filters and order asked", async () => {
    const b = await document(mine, "b-letter");
    const a = await document(mine, "a-cv");
    await document(mine, "c-old", { replacedAt: new Date() });
    const other = await document(theirs, "a-cv");
    expect(
      (await documents.list(db.client, mine, { where: { replacedAt: null }, orderBy: { name: "asc" } })).map((d) => d.documentId),
    ).toEqual([a.documentId, b.documentId]);
    expect(await documents.list(db.client, mine, { where: { documentId: other.documentId } })).toEqual([]);
    expect(await documents.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
  });

  it("creates the owner's document under the id given, never another id or owner from the data", async () => {
    const other = await document(theirs, "cv-main");
    const documentId = randomUUID();
    const made = await documents.create(db.client, mine, documentId, {
      name: "cv-main",
      filename: "cv.pdf",
      mime: "application/pdf",
      size: 4,
      sha256: "0".repeat(64),
      path: `${documentId}.pdf`,
      userId: theirs.userId,
      documentId: other.documentId,
    } as never);
    expect(made).toMatchObject({ documentId, userId: mine.userId });
    expect(await db.client.document.findUniqueOrThrow({ where: { documentId: other.documentId } })).toMatchObject({ userId: theirs.userId, name: "cv-main" });
  });

  it("replaces only the owner's current document of the name, never another user's", async () => {
    const earlier = new Date("2026-01-01T00:00:00Z");
    const old = await document(mine, "cv-main", { replacedAt: earlier });
    const cv = await document(mine, "cv-main");
    const letter = await document(mine, "letter");
    const other = await document(theirs, "cv-main");
    expect((await documents.replace(db.client, mine, "cv-main")).count).toBe(1);
    const rows = await db.client.document.findMany({ where: { documentId: { in: [old.documentId, cv.documentId, letter.documentId, other.documentId] } } });
    const replacedAt = (id: string) => rows.find((r) => r.documentId === id)?.replacedAt;
    expect(replacedAt(cv.documentId)).toBeInstanceOf(Date);
    expect(replacedAt(old.documentId)).toEqual(earlier);
    expect(replacedAt(letter.documentId)).toBeNull();
    expect(replacedAt(other.documentId)).toBeNull();
    expect((await documents.replace(db.client, mine, "cv-main")).count).toBe(0);
    expect((await documents.replace(db.client, theirs, "cv-main")).count).toBe(1);
  });
});
