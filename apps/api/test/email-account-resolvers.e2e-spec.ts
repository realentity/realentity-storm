import { randomUUID } from "node:crypto";
import { ANY_OWNER, createPrismaConnection, emailAccounts, type PrismaConnection } from "@realentity/storm-db";

// M74-T9b, one way in: the resolver of email accounts keeps every read and write within the owner's, whatever the
// filters say; an account by its id, or as the default, is never another user's, and a write never sets its id or owner.
describe("the resolver of email accounts: only the owner's (M74)", () => {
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

  // Made-up sealed parts: the resolver never opens them.
  const sealed = (n: number, keyVersion = 1) => ({
    ciphertext: new Uint8Array([n, 1]),
    iv: new Uint8Array([n, 2]),
    authTag: new Uint8Array([n, 3]),
    wrappedDek: new Uint8Array([n, 4]),
    keyVersion,
  });
  const server = { imapHost: "imap.example.com", imapPort: 993, smtpHost: "smtp.example.com", smtpPort: 465 };
  const account = (owner: { userId: string }, address: string, n = 1, more: { isDefault?: boolean; dateCreated?: Date } = {}) =>
    db.client.emailAccount.create({
      data: { emailAccountId: randomUUID(), userId: owner.userId, address, ...server, ...sealed(n), ...more },
    });
  const row = (emailAccountId: string) => db.client.emailAccount.findUniqueOrThrow({ where: { emailAccountId } });

  it("gets the owner's by its id, with the fields asked; another user's is none", async () => {
    const own = await account(mine, "me@example.com");
    const other = await account(theirs, "me@example.com");
    expect(await emailAccounts.tryGet(db.client, mine, own.emailAccountId)).toEqual(own);
    expect(await emailAccounts.tryGet(db.client, mine, own.emailAccountId, { select: { address: true, imapPort: true } })).toEqual({
      address: "me@example.com",
      imapPort: 993,
    });
    expect(await emailAccounts.tryGet(db.client, mine, other.emailAccountId)).toBeNull();
    expect(await emailAccounts.tryGet(db.client, mine, randomUUID())).toBeNull();
  });

  it("gets the user's default: the one marked, else the oldest; never another user's", async () => {
    expect(await emailAccounts.tryDefault(db.client, mine)).toBeNull();
    await account(theirs, "theirs@example.com", 1, { isDefault: true, dateCreated: new Date("2020-01-01") });
    expect(await emailAccounts.tryDefault(db.client, mine)).toBeNull();
    const oldest = await account(mine, "old@example.com", 2, { dateCreated: new Date("2021-01-01") });
    await account(mine, "new@example.com", 3, { dateCreated: new Date("2022-01-01") });
    expect(await emailAccounts.tryDefault(db.client, mine)).toEqual(oldest);
    const marked = await account(mine, "marked@example.com", 4, { isDefault: true, dateCreated: new Date("2023-01-01") });
    expect(await emailAccounts.tryDefault(db.client, mine, { select: { emailAccountId: true } })).toEqual({
      emailAccountId: marked.emailAccountId,
    });
  });

  it("lists and counts only the owner's, whatever the filters ask, in the order and shape asked; every user's only as ANY_OWNER", async () => {
    await account(mine, "b@example.com");
    await account(mine, "a@example.com", 2, { isDefault: true });
    const other = await account(theirs, "a@example.com");
    const addresses = await emailAccounts.list(db.client, mine, { select: { address: true }, orderBy: { address: "asc" } });
    expect(addresses).toEqual([{ address: "a@example.com" }, { address: "b@example.com" }]);
    const first = await emailAccounts.list(db.client, mine, { orderBy: { address: "desc" }, take: 1 });
    expect(first.map((a) => a.address)).toEqual(["b@example.com"]);
    expect(await emailAccounts.list(db.client, mine, { where: { emailAccountId: other.emailAccountId } })).toEqual([]);
    expect(await emailAccounts.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
    expect(await emailAccounts.count(db.client, mine)).toBe(2);
    expect(await emailAccounts.count(db.client, mine, { isDefault: true })).toBe(1);
    expect(await emailAccounts.count(db.client, mine, { emailAccountId: other.emailAccountId })).toBe(0);
    expect(await emailAccounts.count(db.client, mine, { userId: theirs.userId })).toBe(0);
    const everyone = await emailAccounts.list(db.client, ANY_OWNER, { where: { userId: { in: [mine.userId, theirs.userId] } } });
    expect(everyone).toHaveLength(3);
    expect(await emailAccounts.count(db.client, ANY_OWNER, { userId: { in: [mine.userId, theirs.userId] } })).toBe(3);
  });

  it("creates the user's under the id given, never another id or owner; an address the user has is refused", async () => {
    const emailAccountId = randomUUID();
    const made = await emailAccounts.create(
      db.client,
      mine,
      emailAccountId,
      { address: "me@example.com", ...server, ...sealed(5), userId: theirs.userId, emailAccountId: randomUUID() } as never,
      { select: { emailAccountId: true, address: true } },
    );
    expect(made).toEqual({ emailAccountId, address: "me@example.com" });
    expect((await row(emailAccountId)).userId).toBe(mine.userId);
    expect(await db.client.emailAccount.count({ where: { userId: theirs.userId } })).toBe(0);
    await account(theirs, "taken@example.com");
    await emailAccounts.create(db.client, mine, randomUUID(), { address: "taken@example.com", ...server, ...sealed(6) });
    await expect(
      emailAccounts.create(db.client, mine, randomUUID(), { address: "me@example.com", ...server, ...sealed(7) }),
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("updates the owner's by its id, never its id or owner; another user's is not found and stays", async () => {
    const own = await account(mine, "me@example.com", 1);
    const other = await account(theirs, "me@example.com", 2);
    const changed = await emailAccounts.update(
      db.client,
      mine,
      own.emailAccountId,
      { ...sealed(7, 2), label: "Work", userId: theirs.userId, emailAccountId: randomUUID() } as never,
      { select: { emailAccountId: true, keyVersion: true, label: true } },
    );
    expect(changed).toEqual({ emailAccountId: own.emailAccountId, keyVersion: 2, label: "Work" });
    const after = await row(own.emailAccountId);
    expect([after.userId, Buffer.from(after.wrappedDek)]).toEqual([mine.userId, Buffer.from([7, 4])]);
    await expect(emailAccounts.update(db.client, mine, other.emailAccountId, { label: "taken" })).rejects.toMatchObject({ code: "P2025" });
    expect(await row(other.emailAccountId)).toEqual(other);
  });

  it("clears only the user's default", async () => {
    const own = await account(mine, "me@example.com", 1, { isDefault: true });
    const other = await account(theirs, "them@example.com", 2, { isDefault: true });
    await emailAccounts.clearDefault(db.client, mine);
    expect((await row(own.emailAccountId)).isDefault).toBe(false);
    expect((await row(other.emailAccountId)).isDefault).toBe(true);
  });

  it("marks only the owner's used", async () => {
    const own = await account(mine, "me@example.com");
    const other = await account(theirs, "me@example.com");
    await emailAccounts.markUsed(db.client, mine, own.emailAccountId);
    expect((await row(own.emailAccountId)).lastUsedAt).toBeInstanceOf(Date);
    await expect(emailAccounts.markUsed(db.client, mine, other.emailAccountId)).rejects.toMatchObject({ code: "P2025" });
    expect((await row(other.emailAccountId)).lastUsedAt).toBeNull();
  });

  it("updates only if its data key is still the one read, never another user's, never its id or owner", async () => {
    const own = await account(mine, "me@example.com", 1);
    const other = await account(theirs, "me@example.com", 2);
    const next = { wrappedDek: new Uint8Array([9, 9]), keyVersion: 2 };
    expect(await emailAccounts.updateIf(db.client, mine, other.emailAccountId, other, next)).toBe(false);
    expect(await row(other.emailAccountId)).toEqual(other);
    expect(await emailAccounts.updateIf(db.client, mine, own.emailAccountId, { ...own, keyVersion: 5 }, next)).toBe(false);
    // M74-T9b: the same key version with another data key (the password replaced meanwhile) is stale too.
    expect(await emailAccounts.updateIf(db.client, mine, own.emailAccountId, { ...own, wrappedDek: new Uint8Array([7, 7]) }, next)).toBe(
      false,
    );
    expect(await emailAccounts.updateIf(db.client, mine, own.emailAccountId, own, { ...next, userId: theirs.userId } as never)).toBe(true);
    const after = await row(own.emailAccountId);
    expect([after.userId, after.keyVersion, Buffer.from(after.wrappedDek)]).toEqual([mine.userId, 2, Buffer.from([9, 9])]);
    expect(await emailAccounts.updateIf(db.client, mine, own.emailAccountId, own, next)).toBe(false);
    // Key rotation's, about every user's.
    expect(await emailAccounts.updateIf(db.client, ANY_OWNER, other.emailAccountId, other, next)).toBe(true);
  });

  it("deletes only the owner's; in a batch transaction", async () => {
    const own = await account(mine, "me@example.com");
    const other = await account(theirs, "me@example.com");
    const [gone, kept] = await db.client.$transaction([
      emailAccounts.delete(db.client, mine, own.emailAccountId),
      emailAccounts.delete(db.client, mine, other.emailAccountId),
    ]);
    expect([gone.count, kept.count]).toEqual([1, 0]);
    expect(await db.client.emailAccount.findUnique({ where: { emailAccountId: own.emailAccountId } })).toBeNull();
    expect(await row(other.emailAccountId)).toEqual(other);
  });
});
