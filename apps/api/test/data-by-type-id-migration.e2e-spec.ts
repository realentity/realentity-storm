import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { dropTestDatabase } from "@realentity/storm-testing";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// M74-T5b1: the migration that refers data items, files and uses to their type (and a file to its field) by id. Run on
// a database of its own, migrated to the one before it and holding rows as they were then.
describe("the migration to data by type id (M74-T5b1)", () => {
  const MIGRATIONS = join(__dirname, "../../../packages/db/prisma/migrations");
  const THIS = "20270617000000_data_by_type_id";
  const name = `t5b1_${randomBytes(4).toString("hex")}`;
  let main: PrismaConnection;
  let db: PrismaConnection;

  const ids = {
    user: "00000000-0000-4000-8000-000000000001",
    app: "00000000-0000-4000-8000-000000000002",
    source: "00000000-0000-4000-8000-000000000003",
    book: "00000000-0000-4000-8000-000000000011",
    author: "00000000-0000-4000-8000-000000000012",
    film: "00000000-0000-4000-8000-000000000013",
    scan: "00000000-0000-4000-8000-000000000021",
    // Another App, whose types have the acronyms of those the first App no longer has.
    third: "00000000-0000-4000-8000-000000000004",
  };
  const run = (sql: string) => db.pool.query(sql);
  const migration = (dir: string) => readFileSync(join(MIGRATIONS, dir, "migration.sql"), "utf8");

  beforeAll(async () => {
    main = createPrismaConnection();
    await main.client.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    db = createPrismaConnection({ connectionString: url.toString() });
    // The database is dropped WITH (FORCE) at the end: a connection still open then is ended by the server, which is
    // expected here, not an error of the suite (it failed the run once, CI on #231). Queries still reject as before.
    db.pool.on("error", () => undefined);
    db.pool.on("connect", (client) => client.on("error", () => undefined));
    const before = readdirSync(MIGRATIONS, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name < THIS)
      .map((d) => d.name)
      .sort();
    for (const dir of before) await run(migration(dir));

    // As they were: by acronyms. The types and the field as M74-T4a kept them.
    await run(`
      INSERT INTO "Users" ("userId", "email", "dateUpdated") VALUES ('${ids.user}', 'me@storm.test', now());
      INSERT INTO "Apps" ("appId", "userId", "name", "acronym", "dateUpdated") VALUES
        ('${ids.app}', '${ids.user}', 'Books', 'books', now()), ('${ids.source}', '${ids.user}', 'Films', 'films', now()),
        ('${ids.third}', '${ids.user}', 'Other', 'other', now());
      INSERT INTO "AppTypes" ("typeId", "appId", "acronym", "title", "dateUpdated") VALUES
        ('${ids.book}', '${ids.app}', 'book', 'Book', now()), ('${ids.author}', '${ids.app}', 'author', 'Author', now()),
        ('${ids.film}', '${ids.source}', 'film', 'Film', now()),
        (gen_random_uuid(), '${ids.third}', 'gone', 'Gone', now()), (gen_random_uuid(), '${ids.third}', 'series', 'Series', now());
      INSERT INTO "AppFields" ("fieldId", "typeId", "acronym", "title", "dateUpdated") VALUES ('${ids.scan}', '${ids.book}', 'scan', 'Scan', now());
      INSERT INTO "AppFields" ("fieldId", "typeId", "acronym", "title", "dateUpdated")
        SELECT gen_random_uuid(), "typeId", 'scan', 'Scan', now() FROM "AppTypes" WHERE "appId" = '${ids.third}';
      INSERT INTO "DataEntities" ("dataEntityId", "appId", "type", "key", "value", "mine", "stage", "stageDates") VALUES
        (gen_random_uuid(), '${ids.app}', 'book', 'b1', '{"title":"One"}', '{"note":"mine"}', 'read', '{"read":"2026-12-01T00:00:00.000Z"}'),
        (gen_random_uuid(), '${ids.app}', 'author', 'b1', '{"name":"Ann"}', '{}', NULL, '{}'),
        (gen_random_uuid(), '${ids.app}', 'gone', 'g1', '{}', '{}', NULL, '{}');
      INSERT INTO "AppFiles" ("appFileId", "appId", "type", "field", "key", "filename", "mime", "size", "sha256", "path") VALUES
        (gen_random_uuid(), '${ids.app}', 'book', 'scan', 'b1', 'kept.pdf', 'application/pdf', 1, '${"a".repeat(64)}', 'app-files/kept.pdf'),
        (gen_random_uuid(), '${ids.app}', 'book', 'cover', 'b1', 'field-gone.pdf', 'application/pdf', 1, '${"a".repeat(64)}', 'app-files/f.pdf'),
        (gen_random_uuid(), '${ids.app}', 'gone', 'scan', 'g1', 'type-gone.pdf', 'application/pdf', 1, '${"a".repeat(64)}', 'app-files/t.pdf');
      INSERT INTO "AppUses" ("appUseId", "appId", "name", "sourceAppId", "sourceType", "dateUpdated") VALUES
        (gen_random_uuid(), '${ids.app}', 'film', '${ids.source}', 'film', now()),
        (gen_random_uuid(), '${ids.app}', 'show', '${ids.source}', 'series', now());
    `);
    await run(migration(THIS));
  });

  afterAll(async () => {
    await db.close();
    await dropTestDatabase(main.pool, name);
    await main.close();
  });

  it("gives each data item its type's id, all else as it was; one of a type the App hasn't goes, though another App has one", async () => {
    // As the table is after it (the client knows the table as it is now, M74-T5b2).
    const { rows: items } = await db.pool.query<{ typeId: string; key: string; value: unknown; mine: unknown; stage: string | null; stageDates: unknown }>(
      `SELECT "typeId"::text AS "typeId", "key", "value", "mine", "stage", "stageDates" FROM "DataEntities" ORDER BY "typeId"`,
    );
    expect(items.map((i) => [i.typeId, i.key, i.value, i.mine, i.stage, i.stageDates])).toEqual([
      [ids.book, "b1", { title: "One" }, { note: "mine" }, "read", { read: "2026-12-01T00:00:00.000Z" }],
      [ids.author, "b1", { name: "Ann" }, {}, null, {}],
    ]);
  });

  it("gives each file its type's and field's ids; one of a field or type the App hasn't goes", async () => {
    const files = await db.client.appFile.findMany();
    expect(files.map((f) => [f.filename, f.typeId, f.fieldId, f.key])).toEqual([["kept.pdf", ids.book, ids.scan, "b1"]]);
  });

  it("gives each use the id of the type it reads; one of a type its App hasn't is unfilled, though another App has one", async () => {
    const uses = await db.client.appUse.findMany();
    expect(uses.map((u) => [u.name, u.sourceAppId, u.sourceTypeId])).toEqual([["film", ids.source, ids.film]]);
  });

  it("keeps a type with data items; its App deleted, they go together", async () => {
    await expect(db.client.appType.delete({ where: { typeId: ids.book } })).rejects.toThrow();
    // A type removed: its files and the uses that read it go.
    await db.client.appType.delete({ where: { typeId: ids.film } });
    expect(await db.client.appUse.count()).toBe(0);
    // deleteMany: it returns no row, so no column a later migration adds (M77: Apps.kind) is read.
    await db.client.app.deleteMany({ where: { appId: ids.app } });
    expect([await db.client.dataEntity.count(), await db.client.appFile.count(), await db.client.appType.count({ where: { appId: ids.app } })]).toEqual([0, 0, 0]);
  });
});
