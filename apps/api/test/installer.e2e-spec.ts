import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type BundleCheckView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";

const DISKS = `title: Disks
types:
  disk:
    key: id
    fields:
      id: { type: text, required: true }
      price: { type: money }
`;

const PRICES = `title: Disk prices
app: disks
steps:
  - id: save
    type: data.save
    with:
      type: disk
      items:
        - { id: a, price: 399 }
`;

const BILLS = `title: Bills
types:
  bill:
    key: id
    fields:
      id: { type: text, required: true }
      amount: { type: money }
---
title: Pay
app: bills
steps:
  - id: read
    type: data.read
    with: { type: bill }
`;

// M74-T3: the installer: a copy's acronym, what a file names outside itself, each pipeline saved as itself
describe("the installer (M74-T3)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const file = (...parts: string[]) => parts.join("---\n");
  const check = async (body: object) => (await agent.post("/api/bundles/check").send(body).expect(201)).body as BundleCheckView;

  it("installs a copy under the acronym proposed, or one the user chooses; one taken is refused, never an update", async () => {
    const text = file(DISKS, PRICES);
    await agent.post("/api/bundles").send({ text }).expect(201);

    // Proposed: free among the user's Apps.
    const proposed = await check({ text, mode: "copy" });
    expect(proposed.items[0]).toMatchObject({ kind: "app", name: "Disks 2", acronym: "disks_2", action: "create", errors: [] });

    // Chosen: the App under it, its pipelines in it by it.
    const saved = (await agent.post("/api/bundles").send({ text, mode: "copy", acronym: "my_disks" }).expect(201)).body as BundleCheckView;
    expect(saved.items[0].acronym).toBe("my_disks");
    const copy = await db.client.app.findUniqueOrThrow({ where: { appId: saved.items[0].id! } });
    expect(copy.acronym).toBe("my_disks");
    expect(await db.client.pipeline.count({ where: { appId: copy.appId } })).toBe(1);

    // Taken: refused on the App, nothing saved.
    const taken = await check({ text, mode: "copy", acronym: "disks" });
    expect(taken.ok).toBe(false);
    expect(taken.items[0]).toMatchObject({ action: "create", id: null });
    expect(taken.items[0].errors.map((e) => [e.path, e.message.startsWith('"disks" is taken')])).toEqual([["acronym", true]]);
    await agent.post("/api/bundles").send({ text, mode: "copy", acronym: "disks" }).expect(400);
    expect(await db.client.app.count({ where: { kind: "USER" } })).toBe(2);

    // Only a copy is given one; and it is an acronym.
    await agent.post("/api/bundles/check").send({ text, mode: "update", acronym: "other" }).expect(400);
    await agent.post("/api/bundles/check").send({ text, mode: "copy", acronym: "Not One" }).expect(400);
  });

  it("says what a file names outside itself, as Import binds it: one of the user's, or none; the file's own never", async () => {
    const bills = (await agent.post("/api/bundles").send({ text: BILLS }).expect(201)).body as BundleCheckView;
    const [billsId, payId] = bills.items.map((i) => i.id!);
    const app = `${DISKS}uses:
  bill:
    from: { app: bills, type: bill }
    fields: [amount]
  other:
    from: { app: nope, type: bill }
    fields: [amount]
  again:
    from: { app: bills, type: bill }
    fields: [amount]
  missing:
    from: { app: bills, type: nothing }
    fields: [amount]
`;
    // One of another App (the user's) naming the file's App's pipeline by its path: in the file, though the App is new.
    const elsewhere = `title: Elsewhere
app: bills
trigger: { on: run.finished, pipeline: disks/disk_prices }
steps:
  - id: later
    type: flow.later
    with: { pipeline: disks/disk_prices, after: 1d }
`;
    const after = `title: After paying
app: disks
trigger: { on: run.finished, pipeline: bills/pay }
steps:
  - id: later
    type: flow.later
    with: { pipeline: ghost, after: 1d }
  - id: again
    type: flow.later
    with: { pipeline: disk_prices, after: 1d }
`;
    const text = file(app, PRICES, after, elsewhere);
    const view = await check({ text });
    expect([view.errors, view.items.flatMap((i) => i.errors)]).toEqual([[], []]);
    expect(view.ok).toBe(true);
    expect(view.outside).toEqual([
      { kind: "pipeline", ref: "bills/pay", from: "After paying", found: { id: payId, title: "Bills · Pay" } },
      { kind: "pipeline", ref: "ghost", from: "After paying", found: null },
      { kind: "type", ref: "bills/bill", from: "Disks", found: { id: billsId, title: "Bills · bill" } },
      { kind: "type", ref: "nope/bill", from: "Disks", found: null },
      // Bills is there, without that type.
      { kind: "type", ref: "bills/nothing", from: "Disks", found: null },
    ]);

    // Imported, it is bound as shown: by id.
    await agent.post("/api/bundles").send({ text }).expect(201);
    const follower = await db.client.pipeline.findFirstOrThrow({ where: { name: "After paying" } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: follower.currentVersionId! } });
    const prices = await db.client.pipeline.findFirstOrThrow({ where: { name: "Disk prices" } });
    expect((version.definition as { refs?: { pipelines: Record<string, string> } }).refs?.pipelines).toEqual({ "bills/pay": payId, disk_prices: prices.pipelineId });
  });

  it("an update: the App's saved pipelines the file leaves out are outside it, named by a button and a pipeline once each", async () => {
    const installed = (await agent.post("/api/bundles").send({ text: file(DISKS, PRICES) }).expect(201)).body as BundleCheckView;
    const pricesId = installed.items[1].id!;
    const app = `${DISKS}pages:
  - list: disk
    actions:
      - { label: Price, run: disk_prices }
uses:
  self:
    from: { app: disks, type: disk }
    fields: [price]
`;
    const watch = `title: Watch
app: disks
trigger: { on: run.finished, pipeline: disk_prices }
steps:
  - id: again
    type: flow.later
    with: { pipeline: disk_prices, after: 1d }
`;
    const view = await check({ text: file(app, watch), mode: "update" });
    expect(view.items.map((i) => [i.kind, i.acronym, i.action])).toEqual([
      ["app", "disks", "update"],
      ["pipeline", "watch", "create"],
    ]);
    // Its own App's use is in the file; disk_prices, left out, is the App's saved one.
    expect(view.outside).toEqual([
      { kind: "pipeline", ref: "disk_prices", from: "Disks", found: { id: pricesId, title: "Disks · Disk prices" } },
      { kind: "pipeline", ref: "disk_prices", from: "Watch", found: { id: pricesId, title: "Disks · Disk prices" } },
    ]);
  });

  it("saves each pipeline of a file as itself, though two have one title", async () => {
    const same = (acronym: string, id: string) => `title: Same
acronym: ${acronym}
app: disks
steps:
  - id: save
    type: data.save
    with:
      type: disk
      items:
        - { id: ${id}, price: 1 }
`;
    const saved = (await agent.post("/api/bundles").send({ text: file(DISKS, same("first", "a"), same("second", "b")) }).expect(201)).body as BundleCheckView;
    const [, first, second] = saved.items;
    expect(first.id).not.toBe(second.id);
    const rows = await db.client.pipeline.findMany({ where: { pipelineId: { in: [first.id!, second.id!] } } });
    expect(Object.fromEntries(rows.map((r) => [r.pipelineId, r.acronym]))).toEqual({ [first.id!]: "first", [second.id!]: "second" });
  });
});
