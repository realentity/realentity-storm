import { apps as appResources, createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle, type AppDetailView, type DataTypesView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { saveRow } from "./support/type-ids";

const BILLS = `
title: Bills
types:
  bill:
    key: bill_key
    titleField: issuer
    fields:
      bill_key: { type: text }
      issuer: { type: text }
      amount: { type: money }
      token: { type: text, encrypted: true }
`;

const EXPENSES = `
title: Expenses
types:
  expense:
    key: id
    mine: true
    fields:
      id: { type: text }
      bill: { type: ref, to: bill }
uses:
  bill:
    from: { app: bills, type: bill }
    fields: [bill_key, issuer]
pages:
  - list: expense
`;

const IMPORT = `
title: Bills · Import
app: bills
trigger: manual
steps:
  - id: read
    type: data.read
    with: { type: bill }
  - id: shape
    type: data.mapTo
    with: { items: "{{read.items}}", type: bill, fields: { bill_key: bill_key, issuer: issuer } }
`;

const REPORT = `
title: Expenses · Report
app: expenses
trigger: manual
steps:
  - id: bills
    type: data.read
    with: { type: bill }
`;

// M68-T1: the Data page's read: my types across my Apps, with what is kept of each
describe("GET /data (M68-T1)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany({ where: { kind: { not: "SYSTEM" } } });
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const install = async (source: string) => ((await agent.post("/api/apps").send({ source }).expect(201)).body as AppDetailView).appId;
  const pipeline = async (source: string) => ((await agent.post("/api/pipelines").send({ source }).expect(201)).body as { pipelineId: string }).pipelineId;
  const data = async () => (await agent.get("/api/data").expect(200)).body as DataTypesView;

  it("lists my Apps' types with fields, counts, the Apps that use them and the pipelines that touch them; not Storm's own", async () => {
    const bills = await install(BILLS);
    const expenses = await install(EXPENSES);
    await saveRow(db.client, bills, "bill", { key: "power-11", value: { bill_key: "power-11", issuer: "Power Co" } });
    await saveRow(db.client, bills, "bill", { key: "water-11", value: { bill_key: "water-11", issuer: "Water Co" } });
    await saveRow(db.client, bills, "bill", { key: "gas-10", value: { bill_key: "gas-10", issuer: "Gas Co" }, removedAt: new Date() });
    const imports = await pipeline(IMPORT);
    const report = await pipeline(REPORT);

    // Storm's own Apps are there (made here: a fresh database has none yet), and not listed.
    const me = await db.client.user.findFirstOrThrow({ orderBy: { dateCreated: "asc" } });
    expect(await appResources.ensureSystem(db.client, { userId: me.userId })).not.toHaveLength(0);
    const view = await data();
    expect(view.apps.map((a) => a.app)).toEqual(["Bills", "Expenses"]);
    const [bill] = view.apps[0].types;
    expect(bill).toMatchObject({ type: "bill", title: "Bill", count: 2, mine: false });
    expect(bill.typeId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(bill.fields.map((f) => [f.name, f.kind, f.encrypted])).toEqual([
      ["bill_key", "text", false],
      ["issuer", "text", false],
      ["amount", "money", false],
      ["token", "text", true],
    ]);
    expect(bill.usedBy).toEqual([{ appId: expenses, app: "Expenses", use: "bill", fields: ["bill_key", "issuer"] }]);
    expect(bill.pipelines).toEqual([
      { pipelineId: imports, name: "Bills · Import", appId: bills, app: "Bills", how: ["reads", "writes"] },
      { pipelineId: report, name: "Expenses · Report", appId: expenses, app: "Expenses", how: ["reads"], use: "bill" },
    ]);
    const [expense] = view.apps[1].types;
    expect(expense).toMatchObject({ type: "expense", count: 0, mine: true, usedBy: [], pipelines: [] });
    expect(expense.fields.find((f) => f.name === "bill")).toEqual({ name: "bill", kind: "ref", to: "bill", required: false, mine: true, encrypted: false });

    // The App map draws data.mapTo as writing the type it shapes onto.
    const map = (await agent.get(`/api/apps/${bills}/map`).expect(200)).body as { edges: { from: string; to: string; kind: string }[] };
    expect(map.edges).toEqual(expect.arrayContaining([{ from: `pipeline:${imports}`, to: "type:bill", kind: "writes" }]));
  });

  it("never shows another user's Apps, their items, or their uses of mine", async () => {
    const bills = await install(BILLS);
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      const theirs = await db.client.app.create({ data: { userId: other.userId, name: "Their bills", acronym: acronymFromTitle("Their bills")! } });
      const version = await db.client.appVersion.create({ data: { appId: theirs.appId, version: 1, definition: {}, source: BILLS } });
      await db.client.app.update({ where: { appId: theirs.appId }, data: { currentVersionId: version.appVersionId } });
      await saveRow(db.client, theirs.appId, "bill", { key: "theirs-11", value: { bill_key: "theirs-11", issuer: "Their Co" } });
      const expenses = await db.client.app.create({ data: { userId: other.userId, name: "Their expenses", acronym: acronymFromTitle("Their expenses")! } });
      const typeId = (await db.client.appType.findFirstOrThrow({ where: { appId: bills, acronym: "bill" } })).typeId;
      await db.client.appUse.create({ data: { appId: expenses.appId, name: "bill", sourceAppId: bills, sourceTypeId: typeId } });

      const view = await data();
      expect(view.apps.map((a) => a.appId)).toEqual([bills]);
      expect(view.apps[0].types[0]).toMatchObject({ count: 0, usedBy: [], pipelines: [] });
      expect(JSON.stringify(view)).not.toMatch(/Their|theirs/);
    } finally {
      await db.client.app.deleteMany({ where: { userId: other.userId } });
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });

  it("is empty with no App of mine", async () => {
    expect(await data()).toEqual({ apps: [] });
  });
});
