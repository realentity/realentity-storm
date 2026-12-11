import { apps, createPrismaConnection, StormAcronymTakenError, StormSystemAppError, type PrismaConnection } from "@realentity/storm-db";
import { SYSTEM_APP_KEYS, SYSTEM_APPS } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// M77: Storm's own Apps (Topics, Site recipes, Daily digest): one row of each per user, made when missing; their
// acronyms reserved; never deleted, renamed or edited through the resolver.
describe("the resolver of Apps: Storm's own (M77)", () => {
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

  const rows = (owner: { userId: string }) =>
    db.client.app.findMany({
      where: { userId: owner.userId },
      select: { kind: true, systemKey: true, acronym: true, name: true, currentVersionId: true },
      orderBy: { acronym: "asc" },
    });

  it("makes each of the user's rows once, with the registry's acronym and title and no version", async () => {
    const made = await apps.ensureSystem(db.client, mine);
    expect(made.map((app) => [app.acronym, app.title])).toEqual(SYSTEM_APP_KEYS.map((key) => [SYSTEM_APPS[key].acronym, SYSTEM_APPS[key].title]));
    const again = await apps.ensureSystem(db.client, mine);
    expect(again.map((app) => app.appId)).toEqual(made.map((app) => app.appId));
    expect(await rows(mine)).toEqual([
      { kind: "SYSTEM", systemKey: "daily_digest", acronym: "daily_digest", name: "Daily digest", currentVersionId: null },
      { kind: "SYSTEM", systemKey: "site_recipes", acronym: "site_recipes", name: "Site recipes", currentVersionId: null },
      { kind: "SYSTEM", systemKey: "topics", acronym: "topics", name: "Topics", currentVersionId: null },
    ]);
    expect(await rows(theirs)).toEqual([]);
  });

  it("gets one by its key, made only when it isn't there, and only the owner's", async () => {
    const topics = await apps.system(db.client, mine, "topics");
    expect((await apps.system(db.client, mine, "topics")).appId).toBe(topics.appId);
    const theirTopics = await apps.system(db.client, theirs, "topics");
    expect(theirTopics.appId).not.toBe(topics.appId);
    expect((await rows(mine)).map((app) => app.systemKey)).toEqual(["topics"]);
  });

  it("refuses to make one over an App of the user's that holds its acronym, naming it", async () => {
    await db.client.app.create({ data: { userId: mine.userId, name: "My topics", acronym: "topics" } });
    await expect(apps.system(db.client, mine, "topics")).rejects.toThrow(
      `The App "My topics" holds "topics", the acronym of Storm's own "Topics" App: delete it first`,
    );
  });

  it("gives no App of the user's a reserved acronym, even before the user has Storm's own", async () => {
    await expect(apps.create(db.client, mine, { name: "Mine" }, "site_recipes")).rejects.toThrow(StormAcronymTakenError);
    expect((await apps.create(db.client, mine, { name: "Topics" })).acronym).toBe("topics_2");
    expect((await apps.create(db.client, mine, { name: "Daily digest" })).acronym).toBe("daily_digest_2");
  });

  it("never makes one through create, and never turns an App into one through update", async () => {
    const made = await apps.create(db.client, mine, { name: "Mine", kind: "SYSTEM", systemKey: "topics" } as never);
    const changed = await apps.update(db.client, mine, { kind: "app", id: made.appId }, { kind: "SYSTEM", systemKey: "topics" } as never);
    expect([changed.kind, changed.systemKey]).toEqual(["USER", null]);
  });

  it("refuses to delete, rename or give a version to one; pinning, pausing and its own title are fine", async () => {
    const topics = await apps.system(db.client, mine, "topics");
    const signature = { kind: "app", id: topics.appId } as const;
    await expect(apps.delete(db.client, mine, signature)).rejects.toThrow(new StormSystemAppError("Topics", "deleted"));
    expect(new StormSystemAppError("Topics", "deleted").message).toBe(`"Topics" is one of Storm's own Apps: it can't be deleted`);
    await expect(apps.update(db.client, mine, signature, { name: "Subjects" })).rejects.toThrow(new StormSystemAppError("Topics", "renamed"));
    await expect(
      apps.versions.create(db.client, mine, signature, { version: 1, definition: {}, source: "title: Topics\n", refs: {} }),
    ).rejects.toThrow(new StormSystemAppError("Topics", "edited"));
    const paused = new Date();
    const updated = await apps.update(db.client, mine, signature, { name: "Topics", pinned: true, pausedAt: paused });
    expect([updated.name, updated.pinned, updated.pausedAt]).toEqual(["Topics", true, paused]);
    expect(await db.client.appVersion.count({ where: { appId: topics.appId } })).toBe(0);
    expect((await rows(mine)).map((app) => app.name)).toEqual(["Topics"]);
  });

  it("is still deleted with its user", async () => {
    await apps.ensureSystem(db.client, mine);
    await db.client.user.delete({ where: { userId: mine.userId } });
    expect(await db.client.app.count({ where: { userId: mine.userId } })).toBe(0);
  });

  it("is SYSTEM exactly when it has a key, one per key and user (the database's checks)", async () => {
    await expect(db.client.app.create({ data: { userId: mine.userId, name: "No key", acronym: "no_key", kind: "SYSTEM" } })).rejects.toThrow(
      /Apps_system_key/,
    );
    await expect(db.client.app.create({ data: { userId: mine.userId, name: "Keyed", acronym: "keyed", systemKey: "topics" } })).rejects.toThrow(
      /Apps_system_key/,
    );
    await apps.system(db.client, mine, "topics");
    await expect(
      db.client.app.create({ data: { userId: mine.userId, name: "Again", acronym: "again", kind: "SYSTEM", systemKey: "topics" } }),
    ).rejects.toThrow(/Unique constraint/);
  });

  it("the seed makes them for the user, once, whenever it runs", async () => {
    const seeded = await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } });
    await db.client.app.deleteMany({ where: { userId: seeded.userId, kind: "SYSTEM", systemKey: { not: "topics" } } });
    const topics = await apps.system(db.client, seeded, "topics");
    execFileSync("pnpm", ["exec", "tsx", "prisma/seed.ts"], { cwd: join(__dirname, "../../../packages/db"), env: process.env, shell: true, stdio: "pipe" });
    const system = await db.client.app.findMany({ where: { userId: seeded.userId, kind: "SYSTEM" }, orderBy: { acronym: "asc" } });
    expect(system.map((app) => app.systemKey)).toEqual(["daily_digest", "site_recipes", "topics"]);
    expect(system.find((app) => app.systemKey === "topics")?.appId).toBe(topics.appId);
  });

  it("the migration's rows and reserved acronyms are the registry's", () => {
    const sql = readFileSync(join(__dirname, "../../../packages/db/prisma/migrations/20270623000000_system_apps/migration.sql"), "utf8");
    const values = /VALUES (.*)\) AS s\(key, title\)/.exec(sql)?.[1] ?? "";
    expect([...values.matchAll(/\('([a-z_]+)', '([^']+)'\)/g)].map((m) => [m[1], m[2]])).toEqual(
      SYSTEM_APP_KEYS.map((key) => [key, SYSTEM_APPS[key].title]),
    );
    expect(sql).toContain(`IN (${SYSTEM_APP_KEYS.map((key) => `'${SYSTEM_APPS[key].acronym}'`).join(", ")})`);
  });
});
