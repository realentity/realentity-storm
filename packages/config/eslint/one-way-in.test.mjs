// @ts-check
import { RuleTester } from "eslint";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { nodeConfig } from "./base.mjs";
import { oneWayIn, stormPlugin } from "./one-way-in.mjs";

// M74-T1b: Storm's resources only through their resolvers; today's queries allowed file by file, the list only shrinks.
RuleTester.afterAll = after;
RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const at = (path) => join(ROOT, ...path.split("/"));
const SERVICE = at("apps/api/src/apps/apps.service.ts");
const tester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: "module" } });
const none = [{ allowed: {} }];

tester.run("storm/one-way-in", oneWayIn, {
  valid: [
    // In a resolver, any query.
    { code: "db.app.findFirst({ where: { name } });", filename: at("packages/db/src/resources/apps.ts"), options: none },
    // Tests set up and look at the database.
    { code: "db.client.app.deleteMany();", filename: at("apps/api/test/apps.e2e-spec.ts"), options: none },
    { code: "db.client.app.create({ data });", filename: at("apps/api/test/support/test-app.ts"), options: none },
    { code: "db.client.app.deleteMany();", filename: at("apps/api/src/apps/apps.spec.ts"), options: none },
    { code: "db.client.app.deleteMany();", filename: at("apps/api/evals/builder.eval-spec.ts"), options: none },
    // Tables that hold no Storm resource, and what isn't a query.
    { code: "prisma.client.run.findMany();", filename: SERVICE, options: none },
    { code: "apps.app.render(); app.findFirst(); list.find((a) => a);", filename: SERVICE, options: none },
    { code: "db[table].findMany();", filename: SERVICE, options: none },
    // Allowed for this file and this table, and used.
    { code: "tx.app.update({ where: { appId } });", filename: SERVICE, options: [{ allowed: { app: ["apps/api/src/apps/apps.service.ts"] } }] },
    { code: "await db.$queryRaw`SELECT 1`;", filename: SERVICE, options: [{ allowed: { raw: ["apps/api/src/apps/apps.service.ts"] } }] },
  ],
  invalid: [
    {
      code: "prisma.client.app.findFirst({ where: { userId, name } });",
      filename: SERVICE,
      options: none,
      errors: [{ messageId: "query", data: { table: "app", method: "findFirst" } }],
    },
    {
      code: "tx.pipeline.update({ where: { pipelineId }, data });\nthis.prisma.client.dataEntity.deleteMany();",
      filename: at("apps/worker/src/steps/data.ts"),
      options: none,
      errors: [
        { messageId: "query", data: { table: "pipeline", method: "update" } },
        { messageId: "query", data: { table: "dataEntity", method: "deleteMany" } },
      ],
    },
    {
      // Allowed for another table, or for another file: still refused.
      code: "db.topic.findMany();",
      filename: SERVICE,
      options: [{ allowed: { app: ["apps/api/src/apps/apps.service.ts"], topic: ["apps/api/src/topics/topics.service.ts"] } }],
      errors: [{ messageId: "query", data: { table: "topic", method: "findMany" } }, { messageId: "stale", data: { table: "app" } }],
    },
    {
      code: "await db.$queryRaw`SELECT * FROM \"Apps\"`;\nawait db.$executeRawUnsafe(sql);",
      filename: SERVICE,
      options: none,
      errors: [
        { messageId: "raw", data: { method: "$queryRaw" } },
        { messageId: "raw", data: { method: "$executeRawUnsafe" } },
      ],
    },
    {
      // An allowance the file no longer uses: the list only shrinks.
      code: "const x = 1;",
      filename: SERVICE,
      options: [{ allowed: { pipeline: ["apps/api/src/apps/apps.service.ts"] } }],
      errors: [{ messageId: "stale", data: { table: "pipeline" } }],
    },
  ],
});

describe("the shared Node config", () => {
  it("turns storm/one-way-in on, as an error, for every package that uses it", () => {
    const entries = nodeConfig(ROOT).filter((entry) => entry.rules?.["storm/one-way-in"] !== undefined);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].rules["storm/one-way-in"], "error");
    assert.equal(entries[0].plugins.storm, stormPlugin);
  });
});
