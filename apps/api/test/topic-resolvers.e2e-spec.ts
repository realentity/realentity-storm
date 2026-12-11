import { randomUUID } from "node:crypto";
import { createPrismaConnection, StormNotFoundError, topics, type PrismaConnection } from "@realentity/storm-db";

// M74-T6a1, one way in: the resolver of topics and their sources keeps every read, count and write within the owner's,
// whatever the filters say; a write by id never reaches another user's.
describe("the resolver of topics and their sources: only the owner's (M74)", () => {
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

  const topic = (owner: { userId: string }, name: string) => topics.create(db.client, owner, { name });
  const source = (owner: { userId: string }, topicId: string, location: string, extra: { kind?: "GITHUB" | "MAILBOX"; emailAccountId?: string } = {}) =>
    topics.sources.create(db.client, owner, { topicId, kind: extra.kind ?? "GITHUB", location, ...(extra.emailAccountId ? { emailAccountId: extra.emailAccountId } : {}) });

  it("reads, lists and counts only the owner's topics, whatever the filters ask", async () => {
    const acme = await topic(mine, "Acme");
    const other = await topic(theirs, "Acme");
    expect((await topics.get(db.client, mine, acme.topicId)).name).toBe("Acme");
    await expect(topics.get(db.client, mine, other.topicId)).rejects.toBeInstanceOf(StormNotFoundError);
    expect(await topics.tryGet(db.client, mine, other.topicId)).toBeNull();
    expect((await topics.list(db.client, mine)).map((t) => t.topicId)).toEqual([acme.topicId]);
    expect(await topics.list(db.client, mine, { where: { topicId: other.topicId } })).toEqual([]);
    expect(await topics.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
    expect(await topics.count(db.client, mine)).toBe(1);
    expect(await topics.count(db.client, mine, { topicId: other.topicId })).toBe(0);
    // A name is the user's to check: another user's of the same name isn't in the way.
    expect((await topics.named(db.client, mine, "acme"))?.topicId).toBe(acme.topicId);
    // M74-T6a2: by acronym, only the user's.
    expect(await topics.byAcronyms(db.client, mine, ["acme"])).toEqual([{ topicId: acme.topicId, acronym: "acme" }]);
    await db.client.topic.delete({ where: { topicId: acme.topicId } });
    expect(await topics.named(db.client, mine, "Acme")).toBeNull();
    expect(await topics.byAcronyms(db.client, mine, ["acme"])).toEqual([]);
    expect(other.acronym).toBe("acme");
  });

  it("writes the owner's topic by its id, never another user's, and never its id or owner", async () => {
    const acme = await topic(mine, "Acme");
    const other = await topic(theirs, "Other");
    await expect(topics.update(db.client, mine, other.topicId, { description: "taken" })).rejects.toThrow();
    await expect(topics.delete(db.client, mine, other.topicId)).rejects.toThrow();
    expect(await db.client.topic.findUniqueOrThrow({ where: { topicId: other.topicId } })).toMatchObject({ description: "", userId: theirs.userId });
    // Given an owner or an id, a write keeps its own.
    const made = await topics.create(db.client, mine, { name: "Made", userId: theirs.userId, topicId: other.topicId } as never);
    expect(made.userId).toBe(mine.userId);
    expect(made.topicId).not.toBe(other.topicId);
    // M74-T6a2: nor its acronym, which never changes.
    await topics.update(db.client, mine, acme.topicId, { description: "kept", userId: theirs.userId, acronym: "renamed" } as never);
    expect(await db.client.topic.findUniqueOrThrow({ where: { topicId: acme.topicId } })).toMatchObject({
      description: "kept",
      userId: mine.userId,
      acronym: acme.acronym,
    });
    await topics.delete(db.client, mine, acme.topicId);
    expect(await db.client.topic.count({ where: { topicId: acme.topicId } })).toBe(0);
  });

  it("reads, lists and counts only the owner's sources; the first in the order asked", async () => {
    const acme = await topic(mine, "Acme");
    const other = await topic(theirs, "Acme");
    const a = await source(mine, acme.topicId, "acme/a");
    const b = await source(mine, acme.topicId, "acme/b");
    const theirsSource = await source(theirs, other.topicId, "acme/a");
    expect((await topics.sources.get(db.client, mine, a.topicSourceId)).location).toBe("acme/a");
    await expect(topics.sources.get(db.client, mine, theirsSource.topicSourceId)).rejects.toBeInstanceOf(StormNotFoundError);
    expect(await topics.sources.tryGet(db.client, mine, theirsSource.topicSourceId)).toBeNull();
    expect((await topics.sources.list(db.client, mine, { orderBy: { location: "asc" } })).map((s) => s.location)).toEqual(["acme/a", "acme/b"]);
    expect(await topics.sources.list(db.client, mine, { where: { location: "acme/a", topicId: other.topicId } })).toEqual([]);
    expect((await topics.sources.first(db.client, mine, { where: { location: "acme/a" } }))?.topicSourceId).toBe(a.topicSourceId);
    expect((await topics.sources.first(db.client, mine, { orderBy: { location: "desc" } }))?.topicSourceId).toBe(b.topicSourceId);
    expect(await topics.sources.first(db.client, mine, { where: { topicSourceId: theirsSource.topicSourceId } })).toBeNull();
    expect(await topics.sources.count(db.client, mine)).toBe(2);
    expect(await topics.sources.count(db.client, mine, { topicId: other.topicId })).toBe(0);
    // Per topic: only the ones asked about, only the owner's.
    const lone = await topic(mine, "Lone");
    await source(mine, lone.topicId, "lone/a");
    const counts = await topics.sources.countsByTopic(db.client, mine, [acme.topicId, other.topicId]);
    expect(counts.map((c) => [c.topicId, c._count._all])).toEqual([[acme.topicId, 2]]);
  });

  it("writes the owner's source by its id, never another user's", async () => {
    const acme = await topic(mine, "Acme");
    const other = await topic(theirs, "Other");
    const theirsSource = await source(theirs, other.topicId, "other/a");
    await expect(topics.sources.update(db.client, mine, theirsSource.topicSourceId, { title: "taken" })).rejects.toThrow();
    await expect(topics.sources.delete(db.client, mine, theirsSource.topicSourceId)).rejects.toThrow();
    expect(await db.client.topicSource.findUniqueOrThrow({ where: { topicSourceId: theirsSource.topicSourceId } })).toMatchObject({ title: "", userId: theirs.userId });
    const made = await topics.sources.create(db.client, mine, { topicId: acme.topicId, kind: "GITHUB", location: "acme/a", userId: theirs.userId } as never);
    expect(made.userId).toBe(mine.userId);
    await topics.sources.update(db.client, mine, made.topicSourceId, { title: "Acme" });
    await topics.sources.delete(db.client, mine, made.topicSourceId);
    expect(await db.client.topicSource.count({ where: { topicSourceId: made.topicSourceId } })).toBe(0);
  });

  it("an email account gone takes only the owner's mailbox sources that read it", async () => {
    const account = randomUUID();
    const bytes = Buffer.from("x");
    await db.client.emailAccount.create({
      data: { emailAccountId: account, userId: mine.userId, address: "me@example.com", imapHost: "imap.example.com", imapPort: 993, smtpHost: "smtp.example.com", smtpPort: 465, ciphertext: bytes, iv: bytes, authTag: bytes, wrappedDek: bytes },
    });
    const acme = await topic(mine, "Acme");
    const other = await topic(theirs, "Other");
    await source(mine, acme.topicId, account, { kind: "MAILBOX", emailAccountId: account });
    const kept = await source(mine, acme.topicId, "acme/a", { emailAccountId: account });
    const theirsKept = await source(theirs, other.topicId, account, { kind: "MAILBOX", emailAccountId: account });
    await topics.sources.removeMailboxesOf(db.client, mine, account);
    expect((await db.client.topicSource.findMany({ where: { emailAccountId: account } })).map((s) => s.topicSourceId).sort()).toEqual(
      [kept.topicSourceId, theirsKept.topicSourceId].sort(),
    );
  });
});
