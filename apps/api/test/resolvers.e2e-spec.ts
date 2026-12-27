import { ANY_OWNER, apps, createPrismaConnection, pipelines, StormNotFoundError, type PrismaConnection } from "@realentity/storm-db";
import { StormLookupError } from "@realentity/storm-shared";
import { testsApp } from "./support/in-app";

// M74-T2b, one way in: what the resolvers of Apps and pipelines do besides finding one (acronyms.e2e-spec.ts): every
// list, count, version and write stays within the owner's, whatever the filters say; writes go by signature and never
// change an id, owner or acronym.
describe("the resolvers of Apps and pipelines: only the owner's (M74)", () => {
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

  /** An App saved once: its first version current. */
  const savedApp = async (owner: { userId: string }, name: string) => {
    const app = await apps.create(db.client, owner, { name });
    const version = await apps.versions.create(
      db.client,
      owner,
      { kind: "app", id: app.id },
      { version: 1, definition: { title: name }, source: `title: ${name}\n` },
    );
    return apps.update(db.client, owner, { kind: "app", id: app.id }, { currentVersionId: version.appVersionId });
  };
  /** M77-T3c2: in the App given, else in the owner's Tests App. */
  const savedPipeline = async (owner: { userId: string }, name: string, appId?: string) => {
    const pipeline = await pipelines.create(db.client, owner, { name, appId: appId ?? (await testsApp(db.client, owner.userId)).appId });
    const version = await pipelines.versions.create(
      db.client,
      owner,
      { kind: "pipeline", id: pipeline.id },
      { version: 1, definition: { title: name }, policy: {} },
    );
    return pipelines.update(db.client, owner, { kind: "pipeline", id: pipeline.id }, { currentVersionId: version.pipelineVersionId });
  };

  it("lists and counts only the owner's, whatever the filters ask", async () => {
    await savedApp(mine, "Reading list");
    const other = await savedApp(theirs, "Reading list");
    expect((await apps.list(db.client, mine)).map((a) => a.title)).toEqual(["Reading list"]);
    // Asking for another user's rows by their id or owner still finds none.
    expect(await apps.list(db.client, mine, { where: { appId: other.id } })).toEqual([]);
    expect(await apps.list(db.client, mine, { where: { userId: theirs.userId } })).toEqual([]);
    expect(await apps.count(db.client, mine, { appId: other.id })).toBe(0);
    const theirFeed = await savedPipeline(theirs, "Their feed");
    expect(await pipelines.count(db.client, mine)).toBe(0);
    expect(await pipelines.count(db.client, mine, { pipelineId: theirFeed.id })).toBe(0);
  });

  it("with a select, exactly the fields asked for; else the resource, with its id, acronym and title", async () => {
    const app = await savedApp(mine, "Reading list");
    // An answer passes a selected row on as it is: nothing it didn't ask for.
    expect(await apps.list(db.client, mine, { select: { appId: true, name: true } })).toEqual([{ appId: app.id, name: "Reading list" }]);
    expect(await apps.get(db.client, mine, { kind: "app", id: app.id }, { select: { pinned: true } })).toEqual({ pinned: false });
    expect(await apps.find(db.client, mine, { kind: "app", title: "reading list", scope: mine }, { select: { name: true } })).toEqual({
      name: "Reading list",
    });
    const [saved] = await apps.listCurrent(db.client, mine, { select: { name: true } });
    expect(saved.app).toEqual({ name: "Reading list" });
    expect(saved.version.appVersionId).toBe(app.currentVersionId);
    const withVersions = await apps.get(db.client, mine, { kind: "app", id: app.id }, { include: { versions: true } });
    expect(withVersions.versions.map((v) => v.version)).toEqual([1]);
    expect(withVersions).toMatchObject({ id: app.id, acronym: "reading_list", title: "Reading list" });
  });

  it("lists the saved ones with their current versions, in the order asked", async () => {
    const app = await savedApp(mine, "Reading list");
    await savedPipeline(mine, "Zebra feed", app.id);
    await savedPipeline(mine, "Alpha feed");
    const tests = await testsApp(db.client, mine.userId);
    await pipelines.create(db.client, mine, { name: "Draft only", appId: tests.appId });
    await savedPipeline(theirs, "Their feed");
    const current = await pipelines.listCurrent(db.client, mine, { orderBy: { name: "asc" } });
    expect(current.map(({ pipeline, version }) => [pipeline.title, version.version])).toEqual([
      ["Alpha feed", 1],
      ["Zebra feed", 1],
    ]);
    // The Tests App the pipelines without one of their own are kept in is saved too.
    const appsNow = (await apps.listCurrent(db.client, mine)).map(({ app: a, version }) => [a.id, version.appVersionId]);
    expect(appsNow).toHaveLength(2);
    expect(appsNow).toEqual(expect.arrayContaining([[app.id, app.currentVersionId], [tests.appId, expect.any(String)]]));
    expect(await apps.tryCurrent(db.client, theirs, { kind: "app", id: app.id })).toBeNull();
  });

  it("writes by signature, only the owner's, and never an id, owner or acronym", async () => {
    const app = await savedApp(mine, "Reading list");
    const renamed = await apps.update(
      db.client,
      mine,
      { kind: "app", acronym: "reading_list", scope: mine },
      {
        name: "Reading log",
        ...({ acronym: "reading_log", userId: theirs.userId, appId: "00000000-0000-4000-8000-000000000000" } as object),
      },
    );
    expect(renamed).toMatchObject({ id: app.id, acronym: "reading_list", title: "Reading log", userId: mine.userId });

    // Another user's: none, and nothing changed or deleted.
    await expect(apps.update(db.client, theirs, { kind: "app", id: app.id }, { pinned: true })).rejects.toThrow(StormLookupError);
    await expect(apps.delete(db.client, theirs, { kind: "app", id: app.id })).rejects.toThrow(StormLookupError);
    const pipeline = await savedPipeline(mine, "Book feed", app.id);
    await expect(pipelines.update(db.client, theirs, { kind: "pipeline", id: pipeline.id }, { enabled: true })).rejects.toThrow(
      StormLookupError,
    );
    await expect(pipelines.delete(db.client, theirs, { kind: "pipeline", id: pipeline.id })).rejects.toThrow(StormLookupError);
    expect(await apps.get(db.client, mine, { kind: "app", id: app.id })).toMatchObject({ pinned: false });
    expect(await pipelines.get(db.client, mine, { kind: "pipeline", id: pipeline.id })).toMatchObject({ enabled: false });

    await pipelines.delete(db.client, mine, { kind: "pipeline", id: pipeline.id });
    await apps.delete(db.client, mine, { kind: "app", id: app.id });
    expect(await apps.count(db.client, mine)).toBe(0);
  });

  it("versions: only of the owner's Apps and pipelines", async () => {
    const app = await savedApp(mine, "Reading list");
    const pipeline = await savedPipeline(mine, "Book feed", app.id);
    const appVersionId = app.currentVersionId!;
    const pipelineVersionId = pipeline.currentVersionId!;

    expect(await apps.versions.get(db.client, mine, appVersionId)).toMatchObject({ appId: app.id, version: 1 });
    await expect(apps.versions.get(db.client, theirs, appVersionId)).rejects.toThrow(StormNotFoundError);
    expect(await pipelines.versions.tryGet(db.client, theirs, pipelineVersionId)).toBeNull();
    expect(await apps.versions.list(db.client, theirs, { where: { appId: app.id } })).toEqual([]);
    expect(await pipelines.versions.count(db.client, theirs, { pipelineId: pipeline.id })).toBe(0);
    expect(await pipelines.versions.first(db.client, theirs, { where: { pipelineId: pipeline.id } })).toBeNull();
    expect(await pipelines.versions.first(db.client, mine, { where: { pipelineId: pipeline.id } })).toMatchObject({ pipelineVersionId });

    // Writing one: not to another user's.
    await expect(
      pipelines.versions.create(db.client, theirs, { kind: "pipeline", id: pipeline.id }, { version: 2, definition: {}, policy: {} }),
    ).rejects.toThrow(StormLookupError);
    await expect(apps.versions.update(db.client, theirs, appVersionId, { changeSummary: "theirs" })).rejects.toThrow(StormNotFoundError);
    await expect(pipelines.versions.delete(db.client, theirs, pipelineVersionId)).rejects.toThrow(StormNotFoundError);
    expect(await pipelines.versions.count(db.client, mine, { pipelineId: pipeline.id })).toBe(1);

    // Its own: and never moved to another App or pipeline.
    const other = await savedApp(mine, "Films");
    const moved = await apps.versions.update(db.client, mine, appVersionId, {
      changeSummary: "renamed",
      ...({ appId: other.id } as object),
    });
    expect(moved).toMatchObject({ appId: app.id, changeSummary: "renamed" });
  });

  it("whoever's it is (the worker, about what Storm started): by id, anyone's", async () => {
    const pipeline = await savedPipeline(theirs, "Their feed");
    expect(await pipelines.get(db.client, ANY_OWNER, { kind: "pipeline", id: pipeline.id })).toMatchObject({ userId: theirs.userId });
    expect(await pipelines.versions.get(db.client, ANY_OWNER, pipeline.currentVersionId!)).toMatchObject({ pipelineId: pipeline.id });
    // By acronym, in a user's scope: that user's.
    expect(
      await pipelines.get(db.client, ANY_OWNER, { kind: "pipeline", acronym: "their_feed", scope: { appId: pipeline.appId } }),
    ).toMatchObject({
      id: pipeline.id,
    });
  });

  it("a title two have finds neither, also as a try", async () => {
    const { appId } = await testsApp(db.client, mine.userId);
    await pipelines.create(db.client, mine, { name: "Draft", appId });
    await pipelines.create(db.client, mine, { name: "Draft", appId });
    await expect(pipelines.tryFind(db.client, mine, { kind: "pipeline", title: "Draft", scope: { appId } })).rejects.toThrow(
      'More than one pipeline titled "Draft": "draft", "draft_2"',
    );
    expect(await pipelines.tryFind(db.client, mine, { kind: "pipeline", title: "Nothing", scope: { appId } })).toBeNull();
  });
});
