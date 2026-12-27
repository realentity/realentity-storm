import { createPrismaConnection, recipes, StormAcronymTakenError, type PrismaConnection } from "@realentity/storm-db";
import { randomUUID } from "node:crypto";

// M74-T6c1, one way in: the resolver of site recipes keeps every read and write within the owner's, whatever the filters
// say; the latest version of a recipe is its highest; a write by id never reaches another user's. M74-T6c2: a recipe is
// its identity (acronym, title, site), its content its versions.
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

  const recipe = (owner: { userId: string }, acronym: string, site = "a.example") => recipes.create(db.client, owner, { title: acronym, site }, acronym);
  const version = async (owner: { userId: string }, recipeId: string, n: number) => {
    const { versions } = await recipes.versions.create(db.client, owner, recipeId, { version: n, steps: { url: `https://a.example/${n}` } });
    return versions[0];
  };

  describe("identity", () => {
    it("tryGet: the owner's recipe by its id; another user's is none", async () => {
      const own = await recipe(mine, "a_search");
      const other = await recipe(theirs, "a_search");
      expect(await recipes.tryGet(db.client, mine, own.recipeId)).toMatchObject({ recipeId: own.recipeId, acronym: "a_search", site: "a.example" });
      expect(await recipes.tryGet(db.client, mine, other.recipeId)).toBeNull();
      expect(await recipes.tryGet(db.client, mine, randomUUID())).toBeNull();
    });

    it("byAcronym and byAcronyms: within the user's only", async () => {
      const own = await recipe(mine, "a_search");
      const other = await recipe(theirs, "a_search");
      await recipe(theirs, "b_search");
      expect((await recipes.byAcronym(db.client, mine, "a_search"))?.recipeId).toBe(own.recipeId);
      expect((await recipes.byAcronym(db.client, theirs, "a_search"))?.recipeId).toBe(other.recipeId);
      expect(await recipes.byAcronym(db.client, mine, "b_search")).toBeNull();
      expect(await recipes.byAcronyms(db.client, mine, ["a_search", "b_search"])).toEqual([{ recipeId: own.recipeId, acronym: "a_search" }]);
    });

    it("list: the owner's recipes by acronym, each with its latest version, never another user's", async () => {
      const b = await recipe(mine, "b_search");
      const a = await recipe(mine, "a_search");
      const other = await recipe(theirs, "a_search");
      await version(mine, a.recipeId, 1);
      const a3 = await version(mine, a.recipeId, 3);
      await version(mine, a.recipeId, 2);
      await version(theirs, other.recipeId, 9);
      const listed = await recipes.list(db.client, mine);
      expect(listed.map((r) => [r.acronym, r.latest?.recipeVersionId ?? null])).toEqual([
        ["a_search", a3.recipeVersionId],
        ["b_search", null],
      ]);
      expect(listed.map((r) => r.recipeId)).toEqual([a.recipeId, b.recipeId]);
    });

    it("create: the owner's, never another's; its acronym as asked or made from the title, free among the owner's only", async () => {
      await recipe(theirs, "jobs_search");
      const made = await recipes.create(db.client, mine, { title: "Jobs search", site: "jobs.example", userId: theirs.userId, acronym: "x" } as never);
      expect(made).toMatchObject({ userId: mine.userId, acronym: "jobs_search", title: "Jobs search", site: "jobs.example" });
      // Taken among the owner's: made free from the title; asked for, refused.
      expect((await recipes.create(db.client, mine, { title: "Jobs search", site: "jobs.example" })).acronym).toBe("jobs_search_2");
      await expect(recipes.create(db.client, mine, { title: "Other", site: "jobs.example" }, "jobs_search")).rejects.toThrow(StormAcronymTakenError);
      await expect(recipes.create(db.client, mine, { title: "Other", site: "jobs.example" }, "Not One")).rejects.toThrow(StormAcronymTakenError);
    });
  });

  describe("versions", () => {
    it("list: only the owner's versions, whatever the filters ask, in the order and shape asked", async () => {
      const a = await recipe(mine, "a_search");
      const other = await recipe(theirs, "a_search");
      const a1 = await version(mine, a.recipeId, 1);
      const a2 = await version(mine, a.recipeId, 2);
      const theirs1 = await version(theirs, other.recipeId, 1);
      const ordered = await recipes.versions.list(db.client, mine, { orderBy: { version: "desc" } });
      expect(ordered.map((r) => r.recipeVersionId)).toEqual([a2.recipeVersionId, a1.recipeVersionId]);
      expect(await recipes.versions.list(db.client, mine, { where: { recipeVersionId: theirs1.recipeVersionId } })).toEqual([]);
      expect(await recipes.versions.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
      expect(await recipes.versions.list(db.client, mine, { where: { recipeId: other.recipeId } })).toEqual([]);
      expect(await recipes.versions.list(db.client, mine, { orderBy: { version: "desc" }, take: 1, select: { version: true } })).toEqual([{ version: 2 }]);
    });

    it("latest: the owner's highest version of the recipe; another user's recipe has none", async () => {
      const a = await recipe(mine, "a_search");
      const other = await recipe(theirs, "a_search");
      await version(mine, a.recipeId, 1);
      const a3 = await version(mine, a.recipeId, 3);
      await version(mine, a.recipeId, 2);
      await version(theirs, other.recipeId, 9);
      expect((await recipes.versions.latest(db.client, mine, a.recipeId))?.recipeVersionId).toBe(a3.recipeVersionId);
      expect(await recipes.versions.latest(db.client, mine, other.recipeId)).toBeNull();
      expect(await recipes.versions.latest(db.client, mine, (await recipe(mine, "b_search")).recipeId)).toBeNull();
    });

    it("create: through the owner's recipe, never another user's; never with another id, recipe or owner; in a batch transaction too", async () => {
      const a = await recipe(mine, "a_search");
      const other = await recipe(theirs, "a_search");
      await expect(recipes.versions.create(db.client, mine, other.recipeId, { version: 1, steps: {} })).rejects.toThrow();
      expect(await db.client.recipeVersion.count({ where: { recipeId: other.recipeId } })).toBe(0);
      const id = randomUUID();
      const { versions } = await recipes.versions.create(db.client, mine, a.recipeId, {
        version: 1,
        steps: {},
        userId: theirs.userId,
        recipeVersionId: id,
        recipeId: other.recipeId,
      } as never);
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({ userId: mine.userId, recipeId: a.recipeId, version: 1 });
      expect(versions[0].recipeVersionId).not.toBe(id);
      const [next] = await db.client.$transaction([recipes.versions.create(db.client, mine, a.recipeId, { version: 2, steps: {} })]);
      expect(next.versions[0]).toMatchObject({ userId: mine.userId, version: 2 });
    });

    it("update: the owner's version by its id, never another user's, and never its id, recipe or owner", async () => {
      const a = await recipe(mine, "a_search");
      const other = await recipe(theirs, "a_search");
      const own = await version(mine, a.recipeId, 1);
      const theirs1 = await version(theirs, other.recipeId, 1);
      await expect(recipes.versions.update(db.client, mine, theirs1.recipeVersionId, { brokenReason: "taken" })).rejects.toThrow();
      expect(await db.client.recipeVersion.findUniqueOrThrow({ where: { recipeVersionId: theirs1.recipeVersionId } })).toMatchObject({
        brokenReason: null,
        userId: theirs.userId,
      });
      await recipes.versions.update(db.client, mine, own.recipeVersionId, {
        brokenReason: "kept",
        userId: theirs.userId,
        recipeId: other.recipeId,
        recipeVersionId: randomUUID(),
      } as never);
      expect(await db.client.recipeVersion.findUniqueOrThrow({ where: { recipeVersionId: own.recipeVersionId } })).toMatchObject({
        brokenReason: "kept",
        userId: mine.userId,
        recipeId: a.recipeId,
      });
      // In a batch transaction too.
      await db.client.$transaction([recipes.versions.update(db.client, mine, own.recipeVersionId, { brokenReason: null })]);
      expect((await db.client.recipeVersion.findUniqueOrThrow({ where: { recipeVersionId: own.recipeVersionId } })).brokenReason).toBeNull();
    });
  });
});
