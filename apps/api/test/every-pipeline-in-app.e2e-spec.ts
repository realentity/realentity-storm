import { apps, createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const MIGRATION = join(__dirname, "../../../packages/db/prisma/migrations/20270624000000_every_pipeline_in_an_app/migration.sql");

/** The migration's statements: its DO block whole, then each statement after it. */
function statements(): string[] {
  const sql = readFileSync(MIGRATION, "utf8").replace(/^--.*$/gm, "");
  const end = sql.indexOf("END $$;") + "END $$;".length;
  return [sql.slice(0, end), ...sql.slice(end).split(/;\s*\n/)].map((s) => s.trim()).filter(Boolean);
}

const step = (type: string, more: object = {}) => ({ id: type.replace(".", "_"), type, with: {}, ...more });

// M77-T3c2: every pipeline is in an App. The migration puts each pipeline of no App into one (Storm's own App that sets
// it up, else a small App of its own), writes that App into its current version and its draft, then requires it.
describe("the migration: every pipeline in an App (M77-T3c2)", () => {
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    userId = (await db.client.user.create({ data: { email: `migrated-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@storm.test` } })).userId;
    await apps.ensureSystem(db.client, { userId });
  });

  afterEach(async () => {
    await db.client.user.deleteMany({ where: { userId } });
    // As the migration leaves it, whatever a test did.
    await db.client.$executeRawUnsafe(`ALTER TABLE "Pipelines" ALTER COLUMN "appId" SET NOT NULL`);
  });

  afterAll(async () => {
    await db.close();
  });

  /** As a database from before it: a pipeline of no App, its versions (the last one a draft when `draft`). */
  const before = async (name: string, acronym: string, steps: object[], versions = 1, draft = false) => {
    await db.client.$executeRawUnsafe(`ALTER TABLE "Pipelines" ALTER COLUMN "appId" DROP NOT NULL`);
    const [{ pipelineId }] = await db.client.$queryRawUnsafe<{ pipelineId: string }[]>(
      `INSERT INTO "Pipelines" ("pipelineId", "userId", "name", "acronym", "dateUpdated") VALUES (gen_random_uuid(), $1::uuid, $2, $3, now()) RETURNING "pipelineId"`,
      userId,
      name,
      acronym,
    );
    let current: string | null = null;
    for (let version = 1; version <= versions; version++) {
      const saved = !(draft && version === versions);
      const definition = { title: name, acronym, trigger: "manual", steps, refs: { pipelines: { next: "00000000-0000-4000-8000-0000000000e1" } }, version };
      const row = await db.client.pipelineVersion.create({ data: { pipelineId, version, definition, policy: {}, savedAt: saved ? new Date() : null } });
      if (saved) current = row.pipelineVersionId;
    }
    if (current) await db.client.$executeRawUnsafe(`UPDATE "Pipelines" SET "currentVersionId" = $1::uuid WHERE "pipelineId" = $2::uuid`, current, pipelineId);
    return pipelineId;
  };
  const migrate = async () => {
    for (const statement of statements()) await db.client.$executeRawUnsafe(statement);
  };
  const where = async (pipelineId: string) => {
    const pipeline = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId }, include: { app: true, versions: { orderBy: { version: "asc" } } } });
    const definitions = pipeline.versions.map((v) => v.definition as { app?: string; refs?: { appId?: string } });
    return { app: [pipeline.app.kind, pipeline.app.systemKey ?? pipeline.app.acronym, pipeline.app.name], versions: definitions.map((d) => [d.app ?? null, d.refs?.appId === pipeline.appId]) };
  };

  it("Storm's own Apps take theirs, by their steps; any other gets a small App of its own", async () => {
    const upkeep = await before("Topic upkeep", "topic_upkeep", [step("email.fetch"), step("topic.extract")]);
    const replies = await before("Topic replies", "topic_replies", [step("email.draftReply", { forEach: "{{topics.linked}}" })]);
    const tidy = await before("Topic tidy-up", "topic_tidy", [step("topic.tidy")]);
    const teach = await before("Teach shop_hdd", "teach_shop_hdd", [step("browser.teach")]);
    const tried = await before("Try shop_hdd", "try_shop_hdd", [step("browser.extract")]);
    const digest = await before("Daily digest", "daily_digest_2", [step("notify.digest")]);
    // Replies drafted over what no topic took: the user's own, in a small App.
    const recruiters = await before("Recruiter replies", "recruiter_replies", [step("email.draftReply", { forEach: "{{topics.unlinked}}" })]);
    // A Try of something else, by its title only: the user's; so is one of no steps, and reading a page not as a Try.
    const tryOther = await before("Try harder", "try_harder", [step("notify.telegram")]);
    const tryNothing = await before("Try nothing", "try_nothing", []);
    const prices = await before("Prices", "prices", [step("browser.extract")]);
    // What it is, by its current version, not a newer draft.
    const changed = await before("Changed", "changed", [step("notify.digest")], 2, true);
    const [draft] = await db.client.pipelineVersion.findMany({ where: { pipelineId: changed, savedAt: null } });
    await db.client.pipelineVersion.update({
      where: { pipelineVersionId: draft.pipelineVersionId },
      data: { definition: { ...(draft.definition as object), steps: [step("notify.telegram")] } },
    });
    await migrate();

    expect(await where(upkeep)).toMatchObject({ app: ["SYSTEM", "topics", "Topics"] });
    expect(await where(replies)).toMatchObject({ app: ["SYSTEM", "topics", "Topics"] });
    expect(await where(tidy)).toMatchObject({ app: ["SYSTEM", "topics", "Topics"] });
    expect(await where(teach)).toMatchObject({ app: ["SYSTEM", "site_recipes", "Site recipes"] });
    expect(await where(tried)).toMatchObject({ app: ["SYSTEM", "site_recipes", "Site recipes"] });
    expect(await where(digest)).toMatchObject({ app: ["SYSTEM", "daily_digest", "Daily digest"] });
    expect(await where(recruiters)).toMatchObject({ app: ["USER", "recruiter_replies", "Recruiter replies"] });
    expect(await where(tryOther)).toMatchObject({ app: ["USER", "try_harder", "Try harder"] });
    expect(await where(tryNothing)).toMatchObject({ app: ["USER", "try_nothing", "Try nothing"] });
    expect(await where(prices)).toMatchObject({ app: ["USER", "prices", "Prices"] });
    expect(await where(changed)).toMatchObject({ app: ["SYSTEM", "daily_digest", "Daily digest"] });
    expect((await where(upkeep)).versions).toEqual([["topics", true]]);
  });

  it("a small App: titled as it (60 characters), its acronym free and never a reserved one, one version keeping nothing", async () => {
    await db.client.app.create({ data: { userId, name: "Notes", acronym: "notes" } });
    const notes = await before("Notes", "notes", [step("notify.telegram")]);
    const reserved = await before("Topics, mine", "topics", [step("notify.telegram")]);
    const long = await before(`${"A very long title ".repeat(5)}end`, "long", [step("notify.telegram")]);
    await migrate();

    expect((await where(notes)).app).toEqual(["USER", "notes_2", "Notes"]);
    expect((await where(reserved)).app).toEqual(["USER", "topics_2", "Topics, mine"]);
    const title = (await where(long)).app[2];
    expect(title).toBe("A very long title ".repeat(5).slice(0, 60).trim());
    // What it named it still names, its App's id added.
    const [migrated] = await db.client.pipelineVersion.findMany({ where: { pipelineId: notes } });
    expect((migrated.definition as { refs: object }).refs).toEqual({ pipelines: { next: "00000000-0000-4000-8000-0000000000e1" }, appId: expect.any(String) as unknown });
    const app = await db.client.app.findFirstOrThrow({ where: { userId, acronym: "notes_2" }, include: { versions: true } });
    expect(app.versions.map((v) => [v.version, v.definition, v.source, v.refs])).toEqual([
      [1, { title: "Notes", acronym: "notes_2", icon: "list", pages: [], types: {} }, 'title: "Notes"\nacronym: notes_2\n', { pipelines: {} }],
    ]);
    expect(app.currentVersionId).toBe(app.versions[0].appVersionId);
  });

  it("one of Storm's own Apps the user hasn't yet: a small App, never with a reserved acronym", async () => {
    await db.client.app.deleteMany({ where: { userId, kind: "SYSTEM" } });
    const upkeep = await before("Topic upkeep", "topics", [step("topic.extract")]);
    const digest = await before("Daily digest", "daily_digest", [step("notify.digest")]);
    await migrate();

    expect((await where(upkeep)).app).toEqual(["USER", "topics_2", "Topic upkeep"]);
    expect((await where(digest)).app).toEqual(["USER", "daily_digest_2", "Daily digest"]);
  });

  it("names its App in its current version and its draft; older versions stay; one in an App already stays; again, nothing changes", async () => {
    const feed = await before("Feed", "feed", [step("notify.telegram")], 3, true);
    const only = await before("Only tried", "only_tried", [step("notify.telegram")], 1, true);
    const shelf = await db.client.app.create({ data: { userId, name: "Shelf", acronym: "shelf" } });
    const kept = await db.client.pipeline.create({ data: { userId, name: "Kept", acronym: "kept", appId: shelf.appId } });
    await migrate();

    // v1 as it was; v2 (current) and v3 (its draft) in its App.
    expect((await where(feed)).versions).toEqual([
      [null, false],
      ["feed", true],
      ["feed", true],
    ]);
    // Only a draft: its draft names it.
    expect(await where(only)).toEqual({ app: ["USER", "only_tried", "Only tried"], versions: [["only_tried", true]] });
    expect((await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: kept.pipelineId } })).appId).toBe(shelf.appId);

    const count = await db.client.app.count({ where: { userId } });
    await migrate();
    expect(await db.client.app.count({ where: { userId } })).toBe(count);
    // And then it is required.
    await expect(db.client.$executeRawUnsafe(`UPDATE "Pipelines" SET "appId" = NULL WHERE "pipelineId" = $1::uuid`, feed)).rejects.toThrow();
  });
});
