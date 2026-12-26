import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle } from "@realentity/storm-shared";
import { defaultCatalog } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import { NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { SaveStep } from "../src/steps/data-steps";
import { MapToStep } from "../src/steps/map-to-step";
import { keepTypes, readItem } from "./support/type-ids";

jest.setTimeout(60_000);

const BILLS = `
title: Bills
types:
  bill:
    key: bill_key
    titleField: issuer
    fields:
      bill_key: { type: text, required: true }
      issuer: { type: text, required: true }
      amount: { type: money, currency: currency }
      currency: { type: text }
      due_date: { type: date }
      tags: { type: list, of: text }
`;

const FIELDS = {
  bill_key: "id",
  issuer: "issuer.legalName",
  amount: "total.amount",
  currency: "total.currency",
  due_date: "dueDate",
  tags: "labels[].name",
};

// M75-T1: an API's answer onto a type of the App, then saved
describe("data.mapTo (M75-T1)", () => {
  const catalog = defaultCatalog();
  let db: PrismaConnection;
  let userId: string;
  let appId: string;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  beforeEach(async () => {
    const app = await db.client.app.create({ data: { userId, name: "Bills", acronym: acronymFromTitle("Bills")! } });
    const version = await db.client.appVersion.create({ data: { appId: app.appId, version: 1, definition: {}, source: BILLS } });
    await db.client.app.update({ where: { appId: app.appId }, data: { currentVersionId: version.appVersionId } });
    await keepTypes(db.client, app.appId);
    appId = app.appId;
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
  });

  const context = (stepId: string): StepContext => ({
    runId: randomUUID(),
    userId,
    pipelineId: randomUUID(),
    stepId,
    stepKey: stepId,
    itemIndex: null,
    dryRun: false,
    app: "bills",
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
  });
  const mapTo = (items: unknown[], fields: Record<string, string> = FIELDS) =>
    new MapToStep(db.client).execute(catalog.get("data.mapTo")!.input.parse({ items, type: "bill", fields }), context("bills")) as Promise<{
      items: Record<string, unknown>[];
      invalid: { index: number; key: string | null; problems: string[] }[];
    }>;
  const save = (items: Record<string, unknown>[]) =>
    new SaveStep(db.client).execute(catalog.get("data.save")!.input.parse({ type: "bill", items }), context("save")) as Promise<{ saved: number }>;

  const answer = [
    { id: "pw-12", issuer: { legalName: "Power Co" }, total: { amount: "84.20", currency: "BGN" }, dueDate: "2026-12-20", labels: [{ name: "home" }] },
    { id: "wt-3", issuer: { legalName: "Water Co" }, total: { amount: 12 }, dueDate: "soon" },
    { id: "gs-1", issuer: { legalName: "Gas Co" } },
  ];

  it("puts an answer's items onto the type, each value as its kind; data.save saves them", async () => {
    const mapped = await mapTo(answer);
    expect(mapped.items).toEqual([
      { bill_key: "pw-12", issuer: "Power Co", amount: 84.2, currency: "BGN", due_date: "2026-12-20", tags: ["home"] },
      { bill_key: "gs-1", issuer: "Gas Co" },
    ]);
    expect(mapped.invalid).toEqual([{ index: 1, key: "wt-3", problems: ["due_date (dueDate) isn't a date (2026-11-03)"] }]);
    expect(await save(mapped.items)).toMatchObject({ saved: 2 });
    expect((await readItem(db.client, appId, "bill", "pw-12")).value).toEqual({
      bill_key: "pw-12",
      issuer: "Power Co",
      amount: 84.2,
      currency: "BGN",
      due_date: "2026-12-20",
      tags: ["home"],
    });
  });

  it("fails when no item has the key's path: the answer has changed shape", async () => {
    await expect(mapTo([{ uid: "pw-12", vendor: "Power Co" }])).rejects.toThrow(
      "data.mapTo: none of the 1 items has bill_key (id), issuer (issuer.legalName): has the answer changed? Map bill again from a sample",
    );
  });

  it("gives no items for none", async () => {
    expect(await mapTo([])).toEqual({ items: [], invalid: [] });
  });

  it("refuses a type the App hasn't (its version changed since the pipeline was saved)", async () => {
    await expect(
      new MapToStep(db.client).execute(catalog.get("data.mapTo")!.input.parse({ items: answer, type: "invoice", fields: { id: "id" } }), context("bills")),
    ).rejects.toThrow(/has no type "invoice"/);
  });
});
