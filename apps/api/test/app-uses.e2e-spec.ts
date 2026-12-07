import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { acronymFromTitle, type AppCheckView, type AppDetailView, type AppMapView, type AppUseView, type ChecklistView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";

/** An App that keeps bills; `extra`: more of its bill's fields. */
const BILLS = (name: string, extra = "") => `
title: ${name}
types:
  bill:
    key: bill_key
    fields:
      bill_key: { type: text }
      issuer: { type: text }
      amount: { type: money }
      due_date: { type: date }
      note: { type: longtext, encrypted: true }${extra}
`;

/** An App that reads another App's bills, under the name bill. */
const REPORT = (name = "Report", fields = "[issuer, amount, due_date]") => `
title: ${name}
types:
  expense:
    key: id
    fields: { id: { type: text }, total: { type: money } }
uses:
  bill:
    from: { app: bills, type: bill }
    fields: ${fields}
    help: Your bills, for the monthly expense report
`;

// M66-T1, T2 (the api's half): a use of another App's type, filled by one of my Apps by id; only what fits
describe("an App's uses of other Apps' types (M66)", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const install = async (source: string) => ((await agent.post("/api/apps").send({ source }).expect(201)).body as AppDetailView).appId;
  const uses = async (appId: string) => (await agent.get(`/api/apps/${appId}/uses`).expect(200)).body as AppUseView[];
  const filled = async (appId: string) => Object.fromEntries((await uses(appId)).map((u) => [u.name, u.source && `${u.source.app} › ${u.source.type}`]));

  it("is filled by the App and type it names, installed before or after it; the others that fit are offered", async () => {
    // The report first: nothing to fill it yet.
    const report = await install(REPORT());
    expect(await uses(report)).toEqual([
      expect.objectContaining({ name: "bill", source: null, problems: [], fits: [], use: expect.objectContaining({ help: "Your bills, for the monthly expense report" }) as unknown }),
    ]);
    // Bills installed after: filled by name. Another App with a bill that fits is offered, not chosen.
    const bills = await install(BILLS("Bills"));
    const home = await install(BILLS("Home bills"));
    expect(await filled(report)).toEqual({ bill: "Bills › bill" });
    expect((await uses(report))[0].fits.map((f) => `${f.app} › ${f.type}`)).toEqual(["Bills › bill", "Home bills › bill"]);

    // Chosen by id: a rename of the App it comes from keeps it.
    await agent.put(`/api/apps/${report}/uses`).send({ bill: { appId: home, type: "bill" } }).expect(200);
    await agent.put(`/api/apps/${home}`).send({ source: BILLS("Household") }).expect(200);
    expect(await filled(report)).toEqual({ bill: "Household › bill" });
    await agent.put(`/api/apps/${report}/uses`).send({ bill: null }).expect(200);
    expect(await filled(report)).toEqual({ bill: null });

    // Cleared on purpose: saving the report, the App it names or another App never fills it again behind my back.
    await agent.put(`/api/apps/${report}`).send({ source: REPORT().replace("total: { type: money }", "total: { type: money }, month: { type: text }") }).expect(200);
    await agent.put(`/api/apps/${bills}`).send({ source: BILLS("Bills", "\n      vat: { type: money }") }).expect(200);
    await install(BILLS("Office bills"));
    expect(await filled(report)).toEqual({ bill: null });
  });

  // M74-T2c2: it names the App by its acronym, which a new title doesn't change
  it("filled when the App it names starts to fit: given the fields, never by a new title; a new use of an App, at its save", async () => {
    const report = await install(REPORT());
    const old = await install(BILLS("Old bills"));
    expect(await filled(report)).toEqual({ bill: null });
    await agent.put(`/api/apps/${old}`).send({ source: BILLS("Bills") }).expect(200);
    expect(await filled(report)).toEqual({ bill: null });
    const bills = await install(BILLS("Bills").replace("      due_date: { type: date }\n", ""));
    expect(await filled(report)).toEqual({ bill: null });
    await agent.put(`/api/apps/${bills}`).send({ source: BILLS("Bills") }).expect(200);
    expect(await filled(report)).toEqual({ bill: "Bills › bill" });
    expect((await uses(report))[0].source?.appId).toBe(bills);

    // A use added to an App already installed: filled at that save.
    const notes = await install(REPORT("Notes").replace(/uses:[\s\S]*$/, ""));
    expect(await uses(notes)).toEqual([]);
    await agent.put(`/api/apps/${notes}`).send({ source: REPORT("Notes") }).expect(200);
    expect(await filled(notes)).toEqual({ bill: "Bills › bill" });
  });

  // M66-S1 (this branch's half): another user's App's uses are neither read nor set
  it("another user's App: its uses not found, nor set", async () => {
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    const theirs = await db.client.app.create({ data: { userId: other.userId, name: "Theirs", acronym: acronymFromTitle("Theirs")! } });
    const version = await db.client.appVersion.create({ data: { appId: theirs.appId, version: 1, definition: {}, source: REPORT("Theirs") } });
    await db.client.app.update({ where: { appId: theirs.appId }, data: { currentVersionId: version.appVersionId } });
    const bills = await install(BILLS("Bills"));
    await agent.get(`/api/apps/${theirs.appId}/uses`).expect(404);
    await agent.put(`/api/apps/${theirs.appId}/uses`).send({ bill: { appId: bills, type: "bill" } }).expect(404);
    // And installing my Bills doesn't fill their use.
    expect(await db.client.appUse.count({ where: { appId: theirs.appId } })).toBe(0);
    await db.client.user.delete({ where: { userId: other.userId } });
  });

  it("a choice made stays: the App it names installed later doesn't take it; the chosen type removed: unfilled again; a type that isn't there: refused", async () => {
    const household = await install(BILLS("Household").replace("  bill:", "  payment:"));
    const report = await install(REPORT());
    await agent.put(`/api/apps/${report}/uses`).send({ bill: { appId: household, type: "payment" } }).expect(200);
    await install(BILLS("Bills"));
    expect(await filled(report)).toEqual({ bill: "Household › payment" });

    // Two types of one App that fit: offered by name, the App named first.
    const both = BILLS("Household").replace("  bill:", "  payment:") + BILLS("x").replace(/^[\s\S]*types:\n/, "").replace("  bill:", "  invoice:");
    await agent.put(`/api/apps/${household}`).send({ source: both }).expect(200);
    expect((await uses(report))[0].fits.map((f) => `${f.app} › ${f.type}`)).toEqual(["Bills › bill", "Household › invoice", "Household › payment"]);

    // M74-T5b1: a use holds the type it reads by id; that type removed, the choice goes with it.
    await agent.put(`/api/apps/${household}`).send({ source: BILLS("Household").replace("  bill:", "  invoice:") }).expect(200);
    expect(await uses(report)).toEqual([expect.objectContaining({ source: null, problems: [] })]);
    const refused = (await agent.put(`/api/apps/${report}/uses`).send({ bill: { appId: household, type: "payment" } }).expect(400)).body as { errors: unknown[] };
    expect(refused.errors).toEqual([{ path: "bill", message: "Household has no type payment" }]);
  });

  it("an App of another acronym: waits for my choice", async () => {
    await install(BILLS("Home bills"));
    const report = await install(REPORT());
    expect(await filled(report)).toEqual({ bill: null });
    expect((await uses(report))[0].fits.map((f) => f.app)).toEqual(["Home bills"]);
  });

  it("refuses what doesn't fit: a missing or encrypted field, its own type, another user's App, a name that isn't a use", async () => {
    const bills = await install(BILLS("Bills"));
    const notes = await install(REPORT("Notes", "[issuer, note]"));
    const short = await install(REPORT("Short", "[issuer, vat]"));
    const report = await install(REPORT());
    expect(await filled(notes)).toEqual({ bill: null });
    expect(await filled(short)).toEqual({ bill: null });

    const refused = async (appId: string, body: object) =>
      ((await agent.put(`/api/apps/${appId}/uses`).send(body).expect(400)).body as { errors: { path: string; message: string }[] }).errors;
    expect(await refused(notes, { bill: { appId: bills, type: "bill" } })).toEqual([{ path: "bill", message: "Bills › Bill doesn't fit: note is encrypted" }]);
    expect(await refused(short, { bill: { appId: bills, type: "bill" } })).toEqual([{ path: "bill", message: 'Bills › Bill doesn\'t fit: it has no field "vat"' }]);
    expect(await refused(report, { bill: { appId: report, type: "expense" } })).toEqual([{ path: "bill", message: "an App's own types aren't a use: use them directly" }]);
    expect(await refused(report, { payments: { appId: bills, type: "bill" } })).toEqual([{ path: "payments", message: "isn't one of its uses" }]);

    // Another user's App: not found, as if it weren't there.
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    const theirs = await db.client.app.create({ data: { userId: other.userId, name: "Bills", acronym: acronymFromTitle("Bills")! } });
    expect(await refused(report, { bill: { appId: theirs.appId, type: "bill" } })).toEqual([{ path: "bill", message: "no such App" }]);
    await db.client.user.delete({ where: { userId: other.userId } });
  });

  it("a field the owner removes later: still chosen, said to no longer fit; the owner deleted: let go; a use removed from the YAML: let go", async () => {
    const bills = await install(BILLS("Bills"));
    const report = await install(REPORT());
    expect(await filled(report)).toEqual({ bill: "Bills › bill" });

    await agent.put(`/api/apps/${bills}`).send({ source: BILLS("Bills").replace("      due_date: { type: date }\n", "") }).expect(200);
    expect(await uses(report)).toEqual([expect.objectContaining({ source: expect.objectContaining({ app: "Bills" }) as unknown, problems: ['it has no field "due_date"'] })]);

    await agent.put(`/api/apps/${report}`).send({ source: REPORT().replace(/uses:[\s\S]*$/, "") }).expect(200);
    expect(await db.client.appUse.count({ where: { appId: report } })).toBe(0);

    const again = await install(REPORT("Again"));
    await agent.put(`/api/apps/${bills}`).send({ source: BILLS("Bills") }).expect(200);
    await agent.put(`/api/apps/${again}/uses`).send({ bill: { appId: bills, type: "bill" } }).expect(200);
    await agent.delete(`/api/apps/${bills}`).expect(204);
    expect(await filled(again)).toEqual({ bill: null });

    // Pointed elsewhere after: another App, its type named otherwise, offered and chosen.
    const household = await install(BILLS("Household").replace("  bill:", "  payment:"));
    expect(await filled(again)).toEqual({ bill: null });
    expect((await uses(again))[0].fits).toEqual([{ appId: household, app: "Household", type: "payment", typeTitle: "Payment" }]);
    await agent.put(`/api/apps/${again}/uses`).send({ bill: { appId: household, type: "payment" } }).expect(200);
    expect(await uses(again)).toEqual([expect.objectContaining({ source: { appId: household, app: "Household", type: "payment", typeTitle: "Payment" }, problems: [] })]);
  });

  // M66-T6: a use that targets a field (mine:) is filled only by a type where I typed it
  it("mine: is filled only where the field is mine; elsewhere not offered, and refused", async () => {
    const bills = await install(BILLS("Bills"));
    const mine = REPORT("Mine", "[issuer]").replace("    help:", "    mine: [issuer]\n    help:");
    const report = await install(mine);
    expect(await filled(report)).toEqual({ bill: null });
    expect((await uses(report))[0].fits).toEqual([]);
    const refused = (await agent.put(`/api/apps/${report}/uses`).send({ bill: { appId: bills, type: "bill" } }).expect(400)).body as { errors: unknown[] };
    expect(refused.errors).toEqual([{ path: "bill", message: "Bills › Bill doesn't fit: issuer isn't a field of mine there (typed by me)" }]);

    // The owner keeps it as mine: fills it, by the name it gives.
    await agent.put(`/api/apps/${bills}`).send({ source: BILLS("Bills").replace("issuer: { type: text }", "issuer: { type: text, mine: true }") }).expect(200);
    expect(await filled(report)).toEqual({ bill: "Bills › bill" });
    // And the owner's check says before it stops being mine.
    const check = (await agent.post("/api/apps/check").send({ source: BILLS("Bills"), appId: bills }).expect(201)).body as AppCheckView;
    expect(check.usedBy.map((u) => u.problems)).toEqual([["issuer isn't a field of mine there (typed by me)"]]);
  });

  // M66-T4: the owner's side
  it("the owner lists the Apps that read it; its draft's check names the uses it would no longer fit, and why; the map draws a use", async () => {
    const bills = await install(BILLS("Bills"));
    const report = await install(REPORT());
    const notes = await install(REPORT("Notes", "[issuer]"));
    const detail = (await agent.get(`/api/apps/${bills}`).expect(200)).body as AppDetailView;
    expect(detail.usedBy).toEqual([
      { appId: notes, app: "Notes", use: "bill", type: "bill", typeTitle: "Bill", fields: ["issuer"] },
      { appId: report, app: "Report", use: "bill", type: "bill", typeTitle: "Bill", fields: ["issuer", "amount", "due_date"] },
    ]);
    expect(((await agent.get(`/api/apps/${report}`).expect(200)).body as AppDetailView).usedBy).toEqual([]);

    const check = async (source: string) => ((await agent.post("/api/apps/check").send({ source, appId: bills }).expect(201)).body as AppCheckView).usedBy;
    // A change they don't read: nothing to say.
    expect(await check(BILLS("Bills", "\n      vat: { type: money }"))).toEqual([]);
    expect(await check(BILLS("Bills").replace("      due_date: { type: date }\n", ""))).toEqual([
      { appId: report, app: "Report", use: "bill", type: "bill", typeTitle: "Bill", fields: ["issuer", "amount", "due_date"], problems: ['it has no field "due_date"'] },
    ]);
    expect((await check(BILLS("Bills").replace("issuer: { type: text }", "issuer: { type: text, encrypted: true }"))).map((u) => [u.app, u.problems])).toEqual([
      ["Notes", ["issuer is encrypted"]],
      ["Report", ["issuer is encrypted"]],
    ]);
    expect((await check(BILLS("Bills").replace("  bill:", "  invoice:"))).map((u) => [u.app, u.problems])).toEqual([
      ["Notes", ["it would have no type bill"]],
      ["Report", ["it would have no type bill"]],
    ]);
    // A new App's draft: no one reads it yet.
    expect(((await agent.post("/api/apps/check").send({ source: BILLS("Other bills") }).expect(201)).body as AppCheckView).usedBy).toEqual([]);

    const drawn = (await agent.get(`/api/apps/${report}/map`).expect(200)).body as AppMapView;
    expect(drawn.uses).toEqual([{ id: "use:bill", use: "bill", label: "Bill", detail: "from Bills › Bill" }]);

    // Saved anyway: the use's type goes, and the App that reads it waits for a choice again (M74-T5b1).
    await agent.put(`/api/apps/${bills}`).send({ source: BILLS("Bills").replace("  bill:", "  invoice:") }).expect(200);
    expect((await uses(report))[0]).toEqual(expect.objectContaining({ source: null, problems: [] }));

    const map = (await agent.get(`/api/apps/${report}/map`).expect(200)).body as AppMapView;
    expect(map.uses).toEqual([{ id: "use:bill", use: "bill", label: "Bill", detail: "not chosen yet" }]);
  });

  // M74-T4c: the other App's type by its own title wherever people read it: the choices, the map, what reads it
  it("names the type a use reads by its title: its own title: as written, else made from its acronym", async () => {
    const titled = (title: string) => BILLS("Bills").replace("  bill:\n    key:", `  bill:\n    title: ${title}\n    key:`);
    // Before the App its `from` names is there, the type by the title made from its acronym.
    const report = await install(REPORT());
    expect((await uses(report))[0].fromTitle).toBe("Bill");
    const bills = await install(titled("Invoice"));
    const [use] = await uses(report);
    expect([use.fromTitle, use.source?.type, use.source?.typeTitle, use.fits.map((f) => [f.type, f.typeTitle])]).toEqual(["Invoice", "bill", "Invoice", [["bill", "Invoice"]]]);
    expect(((await agent.get(`/api/apps/${report}/map`).expect(200)).body as AppMapView).uses[0].detail).toBe("from Bills › Invoice");
    expect(((await agent.get(`/api/apps/${bills}`).expect(200)).body as AppDetailView).usedBy.map((u) => [u.type, u.typeTitle])).toEqual([["bill", "Invoice"]]);
    // A draft that retitles it, and drops what the report reads: by the draft's title.
    const check = (await agent.post("/api/apps/check").send({ source: titled("Statement").replace("      due_date: { type: date }\n", ""), appId: bills }).expect(201)).body as AppCheckView;
    expect(check.usedBy.map((u) => [u.type, u.typeTitle])).toEqual([["bill", "Statement"]]);
  });

  it("an App installed from an example lists each use on its checklist until it is filled", async () => {
    const report = await install(REPORT());
    await db.client.app.update({ where: { appId: report }, data: { example: { id: "report", needs: [] } } });
    const item = async () =>
      ((await agent.get(`/api/examples/apps/${report}/checklist`).expect(200)).body as ChecklistView).items.find((i) => i.label.startsWith('Choose where "bill"'));
    expect(await item()).toEqual({ label: 'Choose where "bill" comes from: Your bills, for the monthly expense report', done: false, link: `/apps/${report}#uses` });
    const bills = await install(BILLS("Bills"));
    expect(await item()).toMatchObject({ done: true });
    await agent.put(`/api/apps/${bills}`).send({ source: BILLS("Bills").replace("      amount: { type: money }\n", "") }).expect(200);
    expect(await item()).toMatchObject({ done: false, note: 'Bills › Bill no longer fits: it has no field "amount"' });
  });

  it("an optional use doesn't hold the checklist back until it is chosen and stops fitting", async () => {
    const report = await install(REPORT().replace("    help:", "    optional: true\n    help:"));
    await db.client.app.update({ where: { appId: report }, data: { example: { id: "report", needs: [] } } });
    const item = async () =>
      ((await agent.get(`/api/examples/apps/${report}/checklist`).expect(200)).body as ChecklistView).items.find((i) => i.label.startsWith('Choose where "bill"'));
    expect(await item()).toEqual({ label: 'Choose where "bill" comes from: Your bills, for the monthly expense report (optional)', done: true, link: `/apps/${report}#uses` });
    const bills = await install(BILLS("Bills"));
    expect(await item()).toMatchObject({ done: true });
    await agent.put(`/api/apps/${bills}`).send({ source: BILLS("Bills").replace("      amount: { type: money }\n", "") }).expect(200);
    expect(await item()).toMatchObject({ done: false });

    // Without help: just where it comes from.
    const plain = await install(REPORT("Plain").replace(/ {4}help:.*\n/,"    optional: true\n"));
    await db.client.app.update({ where: { appId: plain }, data: { example: { id: "plain", needs: [] } } });
    const items = ((await agent.get(`/api/examples/apps/${plain}/checklist`).expect(200)).body as ChecklistView).items;
    expect(items.filter((i) => i.label.startsWith("Choose where"))).toEqual([{ label: 'Choose where "bill" comes from (optional)', done: true, link: `/apps/${plain}#uses` }]);
  });
});
