import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { dropTestDatabase } from "@realentity/storm-testing";
import { fromStored, toStored } from "@realentity/storm-shared";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// M74-T5b2: the migration that stores a data item's values, the user's values, its stage and its stage dates by the ids
// of their fields and states. Run on a database of its own, migrated to the one before it and holding data items as
// they were then; what it stores must be what the data items' resolver stores (toStored), so they read back the same.
describe("the migration to values by field id (M74-T5b2)", () => {
  const MIGRATIONS = join(__dirname, "../../../packages/db/prisma/migrations");
  const THIS = "20270618000000_values_by_field_id";
  const name = `t5b2_${randomBytes(4).toString("hex")}`;
  let main: PrismaConnection;
  let db: PrismaConnection;

  const ids = {
    user: "00000000-0000-4000-8000-000000000001",
    app: "00000000-0000-4000-8000-000000000002",
    other: "00000000-0000-4000-8000-000000000003",
    bill: "00000000-0000-4000-8000-000000000011",
    otherBill: "00000000-0000-4000-8000-000000000012",
    due: "00000000-0000-4000-8000-000000000031",
    paid: "00000000-0000-4000-8000-000000000032",
    otherDue: "00000000-0000-4000-8000-000000000033",
  };
  const FIELDS: [string, string][] = [
    ["title", "00000000-0000-4000-8000-000000000021"],
    ["due_date", "00000000-0000-4000-8000-000000000022"],
    ["issuer.name", "00000000-0000-4000-8000-000000000023"],
    ["issuer.address.city", "00000000-0000-4000-8000-000000000024"],
    ["issuer", "00000000-0000-4000-8000-000000000025"],
    ["tags", "00000000-0000-4000-8000-000000000026"],
    ["note", "00000000-0000-4000-8000-000000000027"],
  ];
  const fields = new Map(FIELDS);
  const paths = new Map(FIELDS.map(([path, id]) => [id, path]));

  // As they were: by acronyms. Each: its key, what pipelines wrote, what the user set, its stage and its stage dates.
  const ITEMS: [string, Record<string, unknown>, Record<string, unknown>, string | null, Record<string, string>][] = [
    ["flat", { title: "A", due_date: "2026-12-01" }, { note: "mine" }, "due", { due: "2026-12-01T00:00:00.000Z" }],
    ["unnamed", { title: "B", source: { kept: [1, 2] } }, { note: "n", draft: true }, "paid", { due: "2026-11-01T00:00:00.000Z", paid: "2026-11-05T00:00:00.000Z" }],
    ["nested", { issuer: { name: "X", vat: "1", address: { city: "Y" } } }, {}, null, {}],
    ["holders", { issuer: { name: "X", address: { city: "Y" } } }, {}, null, {}],
    ["empty holder", { issuer: {} }, {}, null, {}],
    ["not an object", { issuer: "X", tags: ["a", "b"] }, {}, null, {}],
    ["nulls", { title: null, due_date: null }, { note: null }, null, {}],
    ["sealed", { title: { $sealed: { at: "x", ciphertext: "y" } } }, {}, null, {}],
    ["a state gone", { title: "C" }, {}, "due", { due: "2026-10-01T00:00:00.000Z", gone: "2026-09-01T00:00:00.000Z" }],
  ];

  const run = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
  const migration = (dir: string) => readFileSync(join(MIGRATIONS, dir, "migration.sql"), "utf8");

  beforeAll(async () => {
    main = createPrismaConnection();
    await main.client.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    db = createPrismaConnection({ connectionString: url.toString() });
    const before = readdirSync(MIGRATIONS, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name < THIS)
      .map((d) => d.name)
      .sort();
    for (const dir of before) await db.pool.query(migration(dir));

    await run(`
      INSERT INTO "Users" ("userId", "email", "dateUpdated") VALUES ('${ids.user}', 'me@storm.test', now());
      INSERT INTO "Apps" ("appId", "userId", "name", "acronym", "dateUpdated") VALUES
        ('${ids.app}', '${ids.user}', 'Bills', 'bills', now()), ('${ids.other}', '${ids.user}', 'Other', 'other', now());
      INSERT INTO "AppTypes" ("typeId", "appId", "acronym", "title", "dateUpdated") VALUES
        ('${ids.bill}', '${ids.app}', 'bill', 'Bill', now()), ('${ids.otherBill}', '${ids.other}', 'bill', 'Bill', now());
      INSERT INTO "AppStates" ("stateId", "typeId", "acronym", "title", "dateUpdated") VALUES
        ('${ids.due}', '${ids.bill}', 'due', 'Due', now()), ('${ids.paid}', '${ids.bill}', 'paid', 'Paid', now()),
        ('${ids.otherDue}', '${ids.otherBill}', 'due', 'Due', now());
    `);
    for (const [path, id] of FIELDS)
      await run(`INSERT INTO "AppFields" ("fieldId", "typeId", "acronym", "title", "dateUpdated") VALUES ($1, $2, $3, $3, now())`, [id, ids.bill, path]);
    // Another App's type of the same acronym, its field of the same acronym: never taken for these.
    await run(`INSERT INTO "AppFields" ("fieldId", "typeId", "acronym", "title", "dateUpdated") VALUES (gen_random_uuid(), $1, 'title', 'Title', now())`, [ids.otherBill]);
    for (const [key, value, mine, stage, stageDates] of ITEMS)
      await run(`INSERT INTO "DataEntities" ("dataEntityId", "appId", "typeId", "key", "value", "mine", "stage", "stageDates") VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7)`, [
        ids.app,
        ids.bill,
        key,
        JSON.stringify(value),
        JSON.stringify(mine),
        stage,
        JSON.stringify(stageDates),
      ]);
    await db.pool.query(migration(THIS));
  });

  afterAll(async () => {
    await db.close();
    await dropTestDatabase(main.pool, name);
    await main.close();
  });

  const stored = async (key: string) => db.client.dataEntity.findFirstOrThrow({ where: { key } });

  it.each(ITEMS.map(([key, value, mine]) => [key, value, mine]))("stores %s's values as the resolver does, and they read back as they were", async (key, value, mine) => {
    const row = await stored(key);
    const [byValue, byMine] = [toStored(value, fields), toStored(mine, fields)];
    expect({ value: row.value, extra: row.extra, mine: row.mine, mineExtra: row.mineExtra }).toEqual({
      value: byValue.byId,
      extra: byValue.extra,
      mine: byMine.byId,
      mineExtra: byMine.extra,
    });
    expect(fromStored({ byId: row.value as Record<string, unknown>, extra: row.extra as Record<string, unknown> }, paths)).toEqual(value);
    expect(fromStored({ byId: row.mine as Record<string, unknown>, extra: row.mineExtra as Record<string, unknown> }, paths)).toEqual(mine);
  });

  it("stores the stage and its dates by the states' ids; a date of a state the type hasn't goes", async () => {
    expect([(await stored("flat")).stageId, (await stored("flat")).stageDates]).toEqual([ids.due, { [ids.due]: "2026-12-01T00:00:00.000Z" }]);
    expect([(await stored("unnamed")).stageId, (await stored("unnamed")).stageDates]).toEqual([
      ids.paid,
      { [ids.due]: "2026-11-01T00:00:00.000Z", [ids.paid]: "2026-11-05T00:00:00.000Z" },
    ]);
    expect([(await stored("nested")).stageId, (await stored("nested")).stageDates]).toEqual([null, {}]);
    expect([(await stored("a state gone")).stageId, (await stored("a state gone")).stageDates]).toEqual([ids.due, { [ids.due]: "2026-10-01T00:00:00.000Z" }]);
  });

  it("keeps a state with data items in it; its App deleted, they go together; its helper is gone", async () => {
    await expect(db.client.appState.delete({ where: { stateId: ids.due } })).rejects.toThrow();
    const helper = await run(`SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'storm_t5b2_stored'`);
    expect(helper.rows).toEqual([{ n: 0 }]);
    // deleteMany: it returns no row, so no column a later migration adds (M77: Apps.kind) is read.
    await db.client.app.deleteMany({ where: { appId: ids.app } });
    expect([await db.client.dataEntity.count(), await db.client.appState.count({ where: { typeId: ids.bill } })]).toEqual([0, 0]);
  });
});
