import { randomUUID } from "node:crypto";
import { ANY_OWNER, createPrismaConnection, googleAccounts, type PrismaConnection } from "@realentity/storm-db";

// M74-T9c, one way in: the resolver of Google accounts keeps every read and write within the owner's, whatever the
// filters say; an account by its id, its address or as the default is never another user's, and a write never sets its
// id or owner.
describe("the resolver of Google accounts: only the owner's (M74)", () => {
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
  const CALENDAR = "https://www.googleapis.com/auth/calendar";
  const account = (
    owner: { userId: string },
    email: string,
    n = 1,
    more: { isDefault?: boolean; dateCreated?: Date; status?: "CONNECTED" | "NEEDS_RECONNECT" } = {},
  ) =>
    db.client.googleAccount.create({
      data: { googleAccountId: randomUUID(), userId: owner.userId, email, scopes: [CALENDAR], ...sealed(n), ...more },
    });
  const row = (googleAccountId: string) => db.client.googleAccount.findUniqueOrThrow({ where: { googleAccountId } });

  it("gets the owner's by its id, with the fields asked; another user's is none", async () => {
    const own = await account(mine, "me@example.com");
    const other = await account(theirs, "me@example.com");
    expect(await googleAccounts.tryGet(db.client, mine, own.googleAccountId)).toEqual(own);
    expect(await googleAccounts.tryGet(db.client, mine, own.googleAccountId, { select: { email: true, status: true } })).toEqual({
      email: "me@example.com",
      status: "CONNECTED",
    });
    expect(await googleAccounts.tryGet(db.client, mine, other.googleAccountId)).toBeNull();
    expect(await googleAccounts.tryGet(db.client, mine, randomUUID())).toBeNull();
  });

  it("gets the user's by its address; another user's of that address is none", async () => {
    expect(await googleAccounts.tryByEmail(db.client, mine, "me@example.com")).toBeNull();
    await account(theirs, "me@example.com");
    expect(await googleAccounts.tryByEmail(db.client, mine, "me@example.com")).toBeNull();
    const own = await account(mine, "me@example.com", 2);
    expect(await googleAccounts.tryByEmail(db.client, mine, "me@example.com")).toEqual(own);
  });

  it("gets the user's default: the one marked, else the oldest; never another user's", async () => {
    expect(await googleAccounts.tryDefault(db.client, mine)).toBeNull();
    await account(theirs, "theirs@example.com", 1, { isDefault: true, dateCreated: new Date("2020-01-01") });
    expect(await googleAccounts.tryDefault(db.client, mine)).toBeNull();
    const oldest = await account(mine, "old@example.com", 2, { dateCreated: new Date("2021-01-01") });
    await account(mine, "new@example.com", 3, { dateCreated: new Date("2022-01-01") });
    expect(await googleAccounts.tryDefault(db.client, mine)).toEqual(oldest);
    const marked = await account(mine, "marked@example.com", 4, { isDefault: true, dateCreated: new Date("2023-01-01") });
    expect(await googleAccounts.tryDefault(db.client, mine, { select: { googleAccountId: true } })).toEqual({
      googleAccountId: marked.googleAccountId,
    });
  });

  it("gets the first of the owner's a filter and an order give; never another user's", async () => {
    const other = await account(theirs, "a@example.com", 1, { dateCreated: new Date("2020-01-01") });
    expect(await googleAccounts.first(db.client, mine)).toBeNull();
    expect(await googleAccounts.first(db.client, mine, { where: { googleAccountId: other.googleAccountId } })).toBeNull();
    expect(await googleAccounts.first(db.client, mine, { where: { userId: theirs.userId } })).toBeNull();
    await account(mine, "old@example.com", 2, { dateCreated: new Date("2021-01-01"), status: "NEEDS_RECONNECT" });
    await account(mine, "new@example.com", 3, { dateCreated: new Date("2022-01-01") });
    expect(await googleAccounts.first(db.client, mine, { orderBy: { dateCreated: "asc" }, select: { email: true } })).toEqual({
      email: "old@example.com",
    });
    expect(
      await googleAccounts.first(db.client, mine, {
        where: { status: "CONNECTED", scopes: { has: CALENDAR } },
        orderBy: { dateCreated: "asc" },
        select: { email: true },
      }),
    ).toEqual({ email: "new@example.com" });
  });

  it("lists and counts only the owner's, whatever the filters ask, in the order and shape asked; every user's only as ANY_OWNER", async () => {
    await account(mine, "b@example.com");
    await account(mine, "a@example.com", 2, { isDefault: true });
    const other = await account(theirs, "a@example.com");
    const emails = await googleAccounts.list(db.client, mine, { select: { email: true }, orderBy: { email: "asc" } });
    expect(emails).toEqual([{ email: "a@example.com" }, { email: "b@example.com" }]);
    const first = await googleAccounts.list(db.client, mine, { orderBy: { email: "desc" }, take: 1 });
    expect(first.map((a) => a.email)).toEqual(["b@example.com"]);
    expect(await googleAccounts.list(db.client, mine, { where: { googleAccountId: other.googleAccountId } })).toEqual([]);
    expect(await googleAccounts.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
    expect(await googleAccounts.count(db.client, mine)).toBe(2);
    expect(await googleAccounts.count(db.client, mine, { isDefault: true })).toBe(1);
    expect(await googleAccounts.count(db.client, mine, { googleAccountId: other.googleAccountId })).toBe(0);
    expect(await googleAccounts.count(db.client, mine, { userId: theirs.userId })).toBe(0);
    const everyone = await googleAccounts.list(db.client, ANY_OWNER, { where: { userId: { in: [mine.userId, theirs.userId] } } });
    expect(everyone).toHaveLength(3);
    expect(await googleAccounts.count(db.client, ANY_OWNER, { userId: { in: [mine.userId, theirs.userId] } })).toBe(3);
  });

  it("creates the user's under the id given, never another id or owner; an address the user has is refused", async () => {
    const googleAccountId = randomUUID();
    const made = await googleAccounts.create(
      db.client,
      mine,
      googleAccountId,
      { email: "me@example.com", ...sealed(5), userId: theirs.userId, googleAccountId: randomUUID() } as never,
      { select: { googleAccountId: true, email: true } },
    );
    expect(made).toEqual({ googleAccountId, email: "me@example.com" });
    expect((await row(googleAccountId)).userId).toBe(mine.userId);
    expect(await db.client.googleAccount.count({ where: { userId: theirs.userId } })).toBe(0);
    await account(theirs, "taken@example.com");
    await googleAccounts.create(db.client, mine, randomUUID(), { email: "taken@example.com", ...sealed(6) });
    await expect(googleAccounts.create(db.client, mine, randomUUID(), { email: "me@example.com", ...sealed(7) })).rejects.toMatchObject({
      code: "P2002",
    });
  });

  it("updates the owner's by its id, never its id or owner; another user's is not found and stays", async () => {
    const own = await account(mine, "me@example.com", 1);
    const other = await account(theirs, "me@example.com", 2);
    const changed = await googleAccounts.update(
      db.client,
      mine,
      own.googleAccountId,
      { ...sealed(7, 2), isDefault: true, userId: theirs.userId, googleAccountId: randomUUID() } as never,
      { select: { googleAccountId: true, keyVersion: true, isDefault: true } },
    );
    expect(changed).toEqual({ googleAccountId: own.googleAccountId, keyVersion: 2, isDefault: true });
    const after = await row(own.googleAccountId);
    expect([after.userId, Buffer.from(after.wrappedDek)]).toEqual([mine.userId, Buffer.from([7, 4])]);
    await expect(googleAccounts.update(db.client, mine, other.googleAccountId, { isDefault: true })).rejects.toMatchObject({
      code: "P2025",
    });
    expect(await row(other.googleAccountId)).toEqual(other);
  });

  it("clears only the user's default", async () => {
    const own = await account(mine, "me@example.com", 1, { isDefault: true });
    const other = await account(theirs, "them@example.com", 2, { isDefault: true });
    await googleAccounts.clearDefault(db.client, mine);
    expect((await row(own.googleAccountId)).isDefault).toBe(false);
    expect((await row(other.googleAccountId)).isDefault).toBe(true);
  });

  it("marks only the owner's as worked; another user's, or none, is left as it is", async () => {
    const own = await account(mine, "me@example.com");
    const other = await account(theirs, "me@example.com");
    await googleAccounts.markWorked(db.client, mine, own.googleAccountId);
    expect((await row(own.googleAccountId)).lastWorkedAt).toBeInstanceOf(Date);
    await googleAccounts.markWorked(db.client, mine, other.googleAccountId);
    await googleAccounts.markWorked(db.client, mine, randomUUID());
    expect((await row(other.googleAccountId)).lastWorkedAt).toBeNull();
  });

  it("marks only the owner's broken, and only while it is connected: the first reason stays", async () => {
    const own = await account(mine, "me@example.com");
    const other = await account(theirs, "me@example.com");
    await googleAccounts.markBroken(db.client, mine, other.googleAccountId, "theirs");
    expect(await row(other.googleAccountId)).toEqual(other);
    await googleAccounts.markBroken(db.client, mine, own.googleAccountId, "revoked");
    const broken = await row(own.googleAccountId);
    expect([broken.status, broken.brokenReason, broken.brokenAt]).toEqual(["NEEDS_RECONNECT", "revoked", expect.any(Date)]);
    await googleAccounts.markBroken(db.client, mine, own.googleAccountId, "again");
    expect(await row(own.googleAccountId)).toEqual(broken);
  });

  it("updates only if its data key is still the one read, never another user's, never its id or owner", async () => {
    const own = await account(mine, "me@example.com", 1);
    const other = await account(theirs, "me@example.com", 2);
    const next = { wrappedDek: new Uint8Array([9, 9]), keyVersion: 2 };
    expect(await googleAccounts.updateIf(db.client, mine, other.googleAccountId, other, next)).toBe(false);
    expect(await row(other.googleAccountId)).toEqual(other);
    expect(await googleAccounts.updateIf(db.client, mine, own.googleAccountId, { ...own, keyVersion: 5 }, next)).toBe(false);
    // M74-T9c: the same key version with another data key (the account reconnected meanwhile) is stale too.
    expect(await googleAccounts.updateIf(db.client, mine, own.googleAccountId, { ...own, wrappedDek: new Uint8Array([7, 7]) }, next)).toBe(
      false,
    );
    expect(await googleAccounts.updateIf(db.client, mine, own.googleAccountId, own, { ...next, userId: theirs.userId } as never)).toBe(
      true,
    );
    const after = await row(own.googleAccountId);
    expect([after.userId, after.keyVersion, Buffer.from(after.wrappedDek)]).toEqual([mine.userId, 2, Buffer.from([9, 9])]);
    expect(await googleAccounts.updateIf(db.client, mine, own.googleAccountId, own, next)).toBe(false);
    // Key rotation's, about every user's.
    expect(await googleAccounts.updateIf(db.client, ANY_OWNER, other.googleAccountId, other, next)).toBe(true);
  });

  it("deletes only the owner's; in a batch transaction", async () => {
    const own = await account(mine, "me@example.com");
    const other = await account(theirs, "me@example.com");
    const [gone, kept] = await db.client.$transaction([
      googleAccounts.delete(db.client, mine, own.googleAccountId),
      googleAccounts.delete(db.client, mine, other.googleAccountId),
    ]);
    expect([gone.count, kept.count]).toEqual([1, 0]);
    expect(await db.client.googleAccount.findUnique({ where: { googleAccountId: own.googleAccountId } })).toBeNull();
    expect(await row(other.googleAccountId)).toEqual(other);
  });
});
