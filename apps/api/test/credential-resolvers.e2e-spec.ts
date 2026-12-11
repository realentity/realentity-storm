import { randomUUID } from "node:crypto";
import { ANY_OWNER, createPrismaConnection, credentials, type PrismaConnection } from "@realentity/storm-db";

// M74-T9a, one way in: the resolver of credentials keeps every read and write within the owner's, whatever the filters
// say; a credential by its id or its name is never another user's, and a write never sets its id or owner.
describe("the resolver of credentials: only the owner's (M74)", () => {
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
  const credential = (owner: { userId: string }, name: string, n = 1) =>
    db.client.credential.create({
      data: { credentialId: randomUUID(), userId: owner.userId, name, kind: "PASSWORD", allowedHosts: ["example.com"], ...sealed(n) },
    });
  const row = (credentialId: string) => db.client.credential.findUniqueOrThrow({ where: { credentialId } });

  it("gets the owner's by its id, with the fields asked; another user's is none", async () => {
    const own = await credential(mine, "github");
    const other = await credential(theirs, "github");
    expect(await credentials.tryGet(db.client, mine, own.credentialId)).toEqual(own);
    expect(await credentials.tryGet(db.client, mine, own.credentialId, { select: { name: true, allowedHosts: true } })).toEqual({
      name: "github",
      allowedHosts: ["example.com"],
    });
    expect(await credentials.tryGet(db.client, mine, other.credentialId)).toBeNull();
    expect(await credentials.tryGet(db.client, mine, randomUUID())).toBeNull();
  });

  it("gets the user's by its name, never another user's of that name", async () => {
    const own = await credential(mine, "session.example.com");
    await credential(theirs, "session.example.com");
    await credential(theirs, "only-theirs");
    expect(await credentials.byName(db.client, mine, "session.example.com")).toEqual(own);
    expect(await credentials.byName(db.client, mine, "only-theirs")).toBeNull();
  });

  it("lists only the owner's, whatever the filters ask, in the order and shape asked; every user's only as ANY_OWNER", async () => {
    await credential(mine, "b");
    await credential(mine, "a");
    await credential(mine, "session:x");
    const other = await credential(theirs, "a");
    const names = await credentials.list(db.client, mine, { select: { name: true }, orderBy: { name: "asc" } });
    expect(names).toEqual([{ name: "a" }, { name: "b" }, { name: "session:x" }]);
    const slots = await credentials.list(db.client, mine, { where: { name: { not: { startsWith: "session:" } } }, orderBy: { name: "asc" }, take: 1 });
    expect(slots.map((c) => c.name)).toEqual(["a"]);
    expect(await credentials.list(db.client, mine, { where: { credentialId: other.credentialId } })).toEqual([]);
    expect(await credentials.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
    const everyone = await credentials.list(db.client, ANY_OWNER, { where: { userId: { in: [mine.userId, theirs.userId] } } });
    expect(everyone).toHaveLength(4);
  });

  it("creates the user's under the id given, never another id or owner; a name the user has is refused", async () => {
    const credentialId = randomUUID();
    const made = await credentials.create(
      db.client,
      mine,
      credentialId,
      { name: "github", kind: "API_KEY", allowedHosts: ["api.github.com"], ...sealed(5), userId: theirs.userId, credentialId: randomUUID() } as never,
      { select: { credentialId: true, name: true } },
    );
    expect(made).toEqual({ credentialId, name: "github" });
    expect((await row(credentialId)).userId).toBe(mine.userId);
    expect(await db.client.credential.count({ where: { userId: theirs.userId } })).toBe(0);
    await credential(theirs, "github");
    await expect(credentials.create(db.client, mine, randomUUID(), { name: "github", kind: "API_KEY", ...sealed(6) })).rejects.toMatchObject({
      code: "P2002",
    });
  });

  it("updates the owner's by its id, never its id or owner; another user's is not found and stays", async () => {
    const own = await credential(mine, "github", 1);
    const other = await credential(theirs, "github", 2);
    const changed = await credentials.update(
      db.client,
      mine,
      own.credentialId,
      { ...sealed(7, 2), userId: theirs.userId, credentialId: randomUUID() } as never,
      { select: { credentialId: true, keyVersion: true } },
    );
    expect(changed).toEqual({ credentialId: own.credentialId, keyVersion: 2 });
    const after = await row(own.credentialId);
    expect([after.userId, Buffer.from(after.wrappedDek)]).toEqual([mine.userId, Buffer.from([7, 4])]);
    await expect(credentials.update(db.client, mine, other.credentialId, { name: "taken" })).rejects.toMatchObject({ code: "P2025" });
    expect(await row(other.credentialId)).toEqual(other);
  });

  it("marks only the owner's used", async () => {
    const own = await credential(mine, "github");
    const other = await credential(theirs, "github");
    await credentials.markUsed(db.client, mine, own.credentialId);
    expect((await row(own.credentialId)).lastUsedAt).toBeInstanceOf(Date);
    await expect(credentials.markUsed(db.client, mine, other.credentialId)).rejects.toMatchObject({ code: "P2025" });
    expect((await row(other.credentialId)).lastUsedAt).toBeNull();
  });

  it("updates only if its data key is still the one read, never another user's, never its id or owner", async () => {
    const own = await credential(mine, "github", 1);
    const other = await credential(theirs, "github", 2);
    const next = { wrappedDek: new Uint8Array([9, 9]), keyVersion: 2 };
    expect(await credentials.updateIf(db.client, mine, other.credentialId, other, next)).toBe(false);
    expect(await row(other.credentialId)).toEqual(other);
    expect(await credentials.updateIf(db.client, mine, own.credentialId, { ...own, keyVersion: 5 }, next)).toBe(false);
    // M74-T9a: the same key version with another data key (the secret replaced meanwhile) is stale too.
    expect(await credentials.updateIf(db.client, mine, own.credentialId, { ...own, wrappedDek: new Uint8Array([7, 7]) }, next)).toBe(false);
    expect(await credentials.updateIf(db.client, mine, own.credentialId, own, { ...next, userId: theirs.userId } as never)).toBe(true);
    const after = await row(own.credentialId);
    expect([after.userId, after.keyVersion, Buffer.from(after.wrappedDek)]).toEqual([mine.userId, 2, Buffer.from([9, 9])]);
    expect(await credentials.updateIf(db.client, mine, own.credentialId, own, next)).toBe(false);
    // Key rotation's, about every user's.
    expect(await credentials.updateIf(db.client, ANY_OWNER, other.credentialId, other, next)).toBe(true);
  });

  it("deletes only the owner's; in a batch transaction", async () => {
    const own = await credential(mine, "github");
    const other = await credential(theirs, "github");
    const [gone, kept] = await db.client.$transaction([
      credentials.delete(db.client, mine, own.credentialId),
      credentials.delete(db.client, mine, other.credentialId),
    ]);
    expect([gone.count, kept.count]).toEqual([1, 0]);
    expect(await db.client.credential.findUnique({ where: { credentialId: own.credentialId } })).toBeNull();
    expect(await row(other.credentialId)).toEqual(other);
  });
});
