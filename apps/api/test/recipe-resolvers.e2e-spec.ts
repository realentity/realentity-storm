import { createPrismaConnection, recipes, type PrismaConnection } from "@realentity/storm-db";

// M74-T6c1, one way in: the resolver of site recipes keeps every read and write within the owner's, whatever the filters
// say; the latest version of a name is its highest; a write by id never reaches another user's.
describe("the resolver of site recipes: only the owner's (M74)", () => {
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

  const recipe = (owner: { userId: string }, name: string, version: number) =>
    recipes.create(db.client, owner, { name, site: name.split("/")[0], version, steps: { url: `https://${name}` } });

  it("lists only the owner's versions, whatever the filters ask, in the order and shape asked", async () => {
    const b1 = await recipe(mine, "b.example/search", 1);
    const a1 = await recipe(mine, "a.example/search", 1);
    const a2 = await recipe(mine, "a.example/search", 2);
    const other = await recipe(theirs, "a.example/search", 3);
    const ordered = await recipes.list(db.client, mine, { orderBy: [{ name: "asc" }, { version: "desc" }] });
    expect(ordered.map((r) => r.siteRecipeId)).toEqual([a2.siteRecipeId, a1.siteRecipeId, b1.siteRecipeId]);
    expect(await recipes.list(db.client, mine, { where: { siteRecipeId: other.siteRecipeId } })).toEqual([]);
    expect(await recipes.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
    expect((await recipes.list(db.client, mine, { where: { name: "a.example/search" }, orderBy: { version: "desc" } })).map((r) => r.version)).toEqual([2, 1]);
    // One row per name, only the fields asked.
    const names = await recipes.list(db.client, mine, { select: { name: true }, distinct: ["name"], orderBy: { name: "asc" } });
    expect(names).toEqual([{ name: "a.example/search" }, { name: "b.example/search" }]);
    expect(await recipes.list(db.client, mine, { orderBy: { version: "desc" }, take: 1, select: { version: true } })).toEqual([{ version: 2 }]);
  });

  it("the latest version of a name is the owner's highest version of it; none is null", async () => {
    await recipe(mine, "a.example/search", 1);
    const a3 = await recipe(mine, "a.example/search", 3);
    await recipe(mine, "a.example/search", 2);
    await recipe(theirs, "a.example/search", 9);
    const theirsOnly = await recipe(theirs, "c.example/search", 1);
    expect((await recipes.latest(db.client, mine, "a.example/search"))?.siteRecipeId).toBe(a3.siteRecipeId);
    expect(await recipes.latest(db.client, mine, "b.example/search")).toBeNull();
    expect(await recipes.latest(db.client, mine, theirsOnly.name)).toBeNull();
  });

  it("creates the owner's version, never with another id or owner; it can go in a batch transaction", async () => {
    const other = await recipe(theirs, "a.example/search", 1);
    const made = await recipes.create(db.client, mine, {
      name: "a.example/search",
      site: "a.example",
      version: 1,
      steps: {},
      userId: theirs.userId,
      siteRecipeId: other.siteRecipeId,
    } as never);
    expect(made.userId).toBe(mine.userId);
    expect(made.siteRecipeId).not.toBe(other.siteRecipeId);
    const [next] = await db.client.$transaction([recipes.create(db.client, mine, { name: "a.example/search", site: "a.example", version: 2, steps: {} })]);
    expect(next).toMatchObject({ userId: mine.userId, version: 2 });
  });

  it("writes the owner's version by its id, never another user's, and never its id or owner", async () => {
    const own = await recipe(mine, "a.example/search", 1);
    const other = await recipe(theirs, "a.example/search", 1);
    await expect(recipes.update(db.client, mine, other.siteRecipeId, { brokenReason: "taken" })).rejects.toThrow();
    expect(await db.client.siteRecipe.findUniqueOrThrow({ where: { siteRecipeId: other.siteRecipeId } })).toMatchObject({
      brokenReason: null,
      userId: theirs.userId,
    });
    await recipes.update(db.client, mine, own.siteRecipeId, { brokenReason: "kept", userId: theirs.userId, siteRecipeId: other.siteRecipeId } as never);
    expect(await db.client.siteRecipe.findUniqueOrThrow({ where: { siteRecipeId: own.siteRecipeId } })).toMatchObject({
      brokenReason: "kept",
      userId: mine.userId,
    });
    // In a batch transaction too.
    await db.client.$transaction([recipes.update(db.client, mine, own.siteRecipeId, { brokenReason: null })]);
    expect((await db.client.siteRecipe.findUniqueOrThrow({ where: { siteRecipeId: own.siteRecipeId } })).brokenReason).toBeNull();
  });
});
