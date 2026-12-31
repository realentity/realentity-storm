import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { QUEUES } from "@realentity/storm-queue";
import {
  type AccessGrantRequest,
  type AccessTokenMadeView,
  type AppDetailView,
  type PublicAppView,
  type PublicItemsView,
  type PublicItemView,
  type PublicTypeView,
} from "@realentity/storm-shared";
import { authenticator } from "otplib";
import request from "supertest";
import { ACCESS_LIMITS } from "../src/auth/token-gate.service";
import { forgetCode } from "./support/access";
import { updateItem } from "./support/type-ids";
import { createTestApp, type TestApp } from "./support/test-app";

const NOTES = `
title: Api notes
acronym: api_notes
types:
  note:
    key: text
    fields:
      text: { type: text, required: true }
      body: { type: longtext }
      size: { type: number }
      owner: { type: text, mine: true }
      project: { type: ref, to: project }
      secret: { type: text, encrypted: true }
      zone: { type: ref, to: area, match: project }
      tag: { type: text, mine: true }
  project:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
  area:
    key: name
    fields:
      name: { type: text, required: true }
      project: { type: ref, to: project }
  feed:
    key: url
    fields:
      url: { type: url, required: true }
  scan:
    key: name
    fields:
      name: { type: text, required: true }
      paper: { type: file, required: true }
      signed: { type: text, required: true, mine: true }
pages:
  - list: note
    add: true
  - list: project
  - list: feed
  - list: scan
    add: true
  - form: scan
    fields: [paper, signed]
`;

const SECRET_APP = `
title: Api secret
acronym: api_secret
types:
  thing:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
`;

/** A setup call that must work: its answer said if it doesn't. */
async function ok(call: request.Test): Promise<void> {
  const answer = await call;
  if (answer.status !== 201) throw new Error(`${answer.status} ${JSON.stringify(answer.body)}`);
}

const LIMITS = { failuresPerAddress: 100_000, failureWindowMs: 60_000, blockMs: 60_000, callsPerTokenPerMinute: 100_000, logDays: 30 };

// M81-T2: the data API (M81-I1), and the rights matrix (M81-S3)
describe("the public data API", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let notesId: string;
  let secretId: string;
  let noteType: string;
  let projectType: string;
  let areaType: string;
  let feedType: string;
  let scanType: string;
  let thingType: string;

  const make = async (name: string, grants: Partial<AccessGrantRequest>[]) => {
    forgetCode(api);
    const body = { name, code: authenticator.generate(api.totpSecret), grants };
    return ((await agent.post("/api/access-tokens").send(body).expect(201)).body as AccessTokenMadeView).token;
  };
  const as = (token: string) => ({
    get: (path: string) => request(api.http).get(`/api/v1${path}`).set("Authorization", `Bearer ${token}`),
    post: (path: string, body: object) => request(api.http).post(`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body),
    patch: (path: string, body: object) => request(api.http).patch(`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body),
    delete: (path: string) => request(api.http).delete(`/api/v1${path}`).set("Authorization", `Bearer ${token}`),
  });
  /** A grant on one of the notes' types: a grant names its type, none covers all of them. */
  const grant = (over: Partial<AccessGrantRequest> & { typeId: string }): Partial<AccessGrantRequest> => ({ appId: notesId, ...over });
  /** The same rights on each type the App has now, one grant a type. */
  const everyType = async (appId: string, rights: Pick<Partial<AccessGrantRequest>, "read" | "write" | "changeMine">) =>
    (await db.client.appType.findMany({ where: { appId }, select: { typeId: true } })).map(({ typeId }) => ({ appId, typeId, ...rights }));

  beforeAll(async () => {
    api = await createTestApp({ overrides: [{ provide: ACCESS_LIMITS, useValue: LIMITS }] });
    agent = await api.signedIn();
    db = createPrismaConnection();
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { acronym: { in: ["api_notes", "api_secret"] } } });
    const made = await agent.post("/api/apps").send({ source: NOTES });
    if (made.status !== 201) throw new Error(JSON.stringify(made.body));
    notesId = (made.body as AppDetailView).appId;
    secretId = ((await agent.post("/api/apps").send({ source: SECRET_APP }).expect(201)).body as AppDetailView).appId;
    const typeId = async (acronym: string) => (await db.client.appType.findFirstOrThrow({ where: { appId: notesId, acronym } })).typeId;
    noteType = await typeId("note");
    projectType = await typeId("project");
    areaType = await typeId("area");
    feedType = await typeId("feed");
    scanType = await typeId("scan");
    thingType = (await db.client.appType.findFirstOrThrow({ where: { appId: secretId, acronym: "thing" } })).typeId;
    // The user's own items, made on the pages.
    await ok(agent.post(`/api/apps/${notesId}/pages/project`).send({ values: { name: "Home" } }));
    // Their values as pipelines would write them (size, project, a sealed secret's stand-in): beside the user's own.
    for (const [text, size] of [["Apples", 3], ["Bread", 1], ["Cheese", 2]] as const) {
      await ok(agent.post(`/api/apps/${notesId}/pages/note`).send({ values: { text, owner: "me" } }));
      await updateItem(db.client, notesId, "note", text, { value: { text, size, project: "Home", secret: "s3cret-value" } });
    }
    await ok(agent.post(`/api/apps/${secretId}/pages/thing`).send({ values: { name: "Hidden" } }));
  });

  afterAll(async () => {
    await db.client.accessToken.deleteMany();
    await db.client.app.deleteMany({ where: { appId: { in: [notesId, secretId] } } });
    await db.close();
    await api.close();
  });

  it("lists only the granted Apps and types, by id or acronym, never a credential or an encrypted field", async () => {
    const reader = as(await make("reader", [grant({ typeId: noteType, read: true })]));
    const apps = (await reader.get("/apps").expect(200)).body as PublicAppView[];
    expect(apps).toEqual([{ appId: notesId, acronym: "api_notes", name: "Api notes", types: [{ typeId: noteType, acronym: "note", title: expect.any(String) as string }], run: false }]);

    for (const ref of [notesId, "api_notes"]) {
      const types = (await reader.get(`/apps/${ref}/types`).expect(200)).body as PublicTypeView[];
      expect(types.map((t) => t.acronym)).toEqual(["note"]);
      expect(types[0].fields.map((f) => f.name)).toEqual(["text", "body", "size", "owner", "project", "zone", "tag"]);
      expect(types[0].mine).toBe(false);
      expect(types[0].fields.filter((f) => f.mine).map((f) => f.name)).toEqual(["owner", "tag"]);
      expect(types[0].rights).toEqual({ read: true, write: false, changeMine: false });
    }
    await reader.get(`/apps/${secretId}/types`).expect(404);
    await reader.get("/apps/api_secret/types").expect(404);
    await reader.get("/apps/no_such_app/types").expect(404);
    await reader.get(`/apps/api_notes/types/project/items`).expect(404);
  });

  it("reads items: filtered, sorted, a page at a time", async () => {
    const reader = as(await make("lister", [grant({ typeId: noteType, read: true })]));
    const all = (await reader.get("/apps/api_notes/types/note/items?sort=size").expect(200)).body as PublicItemsView;
    expect(all.items.map((i) => i.key)).toEqual(["Bread", "Cheese", "Apples"]);
    expect(all.total).toBe(3);
    for (const item of all.items) {
      expect(item.values).not.toHaveProperty("secret");
      expect(JSON.stringify(item)).not.toContain("s3cret");
    }
    const where = encodeURIComponent(JSON.stringify([{ field: "size", op: "gte", value: 2 }]));
    const page = (await reader.get(`/apps/api_notes/types/note/items?where=${where}&sort=-size&limit=1&offset=1`).expect(200)).body as PublicItemsView;
    expect(page).toEqual(expect.objectContaining({ total: 2, offset: 1, limit: 1 }));
    expect(page.items.map((i) => i.key)).toEqual(["Cheese"]);

    const one = (await reader.get("/apps/api_notes/types/note/items/Bread").expect(200)).body as PublicItemView;
    expect(one.values).toEqual(expect.objectContaining({ text: "Bread", size: 1, owner: "me", project: "Home" }));
    await reader.get("/apps/api_notes/types/note/items/Nothing").expect(404);

    // A field it doesn't serve can't be filtered or sorted by either.
    await reader.get(`/apps/api_notes/types/note/items?where=${encodeURIComponent(JSON.stringify([{ field: "secret", op: "eq", value: "s3cret-value" }]))}`).expect(400);
    await reader.get("/apps/api_notes/types/note/items?sort=secret").expect(400);
    await reader.get("/apps/api_notes/types/note/items?where=not-json").expect(400);
    await reader.get("/apps/api_notes/types/note/items?limit=501").expect(400);
    await reader.get("/apps/api_notes/types/note/items?extra=1").expect(400);
  });

  it("writes as the token: no field of mine without changeMine, no key change, nothing closed to it", async () => {
    const writer = as(await make("writer", [grant({ typeId: noteType, read: true, write: true })]));
    await db.client.$executeRaw`DELETE FROM pgboss.job WHERE name = ${QUEUES.events}`;
    const added = (await writer.post("/apps/api_notes/types/note/items", { values: { text: "Dates", body: "from a script", size: 5 } }).expect(201)).body as PublicItemView;
    expect(added.key).toBe("Dates");
    expect(added.values).toEqual(expect.objectContaining({ body: "from a script", size: 5 }));
    // The App's pipelines are told a token made it, and which.
    const told = await db.client.$queryRaw<{ data: { data: Record<string, unknown> } }[]>`SELECT data FROM pgboss.job WHERE name = ${QUEUES.events} ORDER BY created_on`;
    expect(told.map((e) => e.data.data)).toEqual([expect.objectContaining({ type: "note", key: "Dates", by: "token", token: { id: expect.any(String) as string, name: "writer" } })]);

    const changed = (await writer.patch("/apps/api_notes/types/note/items/Dates", { values: { size: 6, body: null } }).expect(200)).body as PublicItemView;
    expect(changed.values.size).toBe(6);
    expect(changed.values).not.toHaveProperty("body");

    const mine = await writer.patch("/apps/api_notes/types/note/items/Dates", { values: { owner: "someone" } }).expect(403);
    expect(JSON.stringify(mine.body)).toContain("changeMine");
    await writer.post("/apps/api_notes/types/note/items", { values: { text: "Eggs", owner: "x" } }).expect(403);
    await writer.patch("/apps/api_notes/types/note/items/Dates", { values: { text: "Renamed" } }).expect(400);
    await writer.patch("/apps/api_notes/types/note/items/Dates", { values: { secret: "x" } }).expect(400);
    await writer.patch("/apps/api_notes/types/note/items/Dates", { values: { nothing: 1 } }).expect(400);
    // A ref to a type it doesn't read: refused, so it can't learn which projects there are.
    await writer.patch("/apps/api_notes/types/note/items/Dates", { values: { project: "Home" } }).expect(403);
    await writer.patch("/apps/api_notes/types/note/items/Dates", { values: { project: "Nowhere" } }).expect(403);
    // Writing a field a ref matches (zone matches project) checks what that ref points at: it needs read there too.
    const projects = as(await make("projects", [grant({ typeId: noteType, read: true, write: true }), grant({ typeId: projectType, read: true })]));
    const matched = await projects.patch("/apps/api_notes/types/note/items/Dates", { values: { project: "Home" } }).expect(403);
    expect(JSON.stringify(matched.body)).toContain("zone");
    await writer.patch("/apps/api_notes/types/note/items/Dates", { values: {} }).expect(400);
    // An item holding a field of mine (yours; owner, though not tag) isn't deleted without changeMine.
    await writer.delete("/apps/api_notes/types/note/items/Apples").expect(403);
    // A type added by pipelines isn't added to by hand.
    const feeds = as(await make("feeds", [grant({ typeId: feedType, read: true, write: true })]));
    await feeds.post("/apps/api_notes/types/feed/items", { values: { url: "https://example.com/feed" } }).expect(409);

    // The user's own value of a field stays theirs: the token didn't touch it.
    expect(((await writer.get("/apps/api_notes/types/note/items/Apples").expect(200)).body as PublicItemView).values.owner).toBe("me");
    await writer.delete("/apps/api_notes/types/note/items/Dates").expect(204);
    await writer.get("/apps/api_notes/types/note/items/Dates").expect(404);
  });

  it("writes fields of mine and a type of mine only with changeMine", async () => {
    const trusted = as(
      await make("trusted", [grant({ typeId: noteType, read: true, write: true, changeMine: true }), grant({ typeId: projectType, read: true, write: true, changeMine: true }), grant({ typeId: areaType, read: true })]),
    );
    await trusted.post("/apps/api_notes/types/project/items", { values: { name: "Work" } }).expect(201);
    const changed = (await trusted.patch("/apps/api_notes/types/note/items/Bread", { values: { owner: "script", project: "Work" } }).expect(200)).body as PublicItemView;
    expect(changed.values).toEqual(expect.objectContaining({ owner: "script", project: "Work" }));
    await trusted.patch("/apps/api_notes/types/note/items/Bread", { values: { project: "Nowhere" } }).expect(400);
    // A type of mine: it and every field of it are the user's own.
    const project = ((await trusted.get("/apps/api_notes/types").expect(200)).body as PublicTypeView[]).find((t) => t.acronym === "project");
    expect(project?.mine).toBe(true);
    expect(project?.fields.map((f) => [f.name, f.mine])).toEqual([["name", true]]);

    const untrusted = as(await make("untrusted", [grant({ typeId: projectType, read: true, write: true })]));
    await untrusted.post("/apps/api_notes/types/project/items", { values: { name: "Other" } }).expect(403);
    await untrusted.delete("/apps/api_notes/types/project/items/Work").expect(403);

    // Bread points at Work: the answer says so without naming what points at it.
    const pointed = await trusted.delete("/apps/api_notes/types/project/items/Work").expect(409);
    expect(JSON.stringify(pointed.body)).not.toMatch(/note|Bread/i);
    // force only with write on each of the App's types: what points at it may be a type the token doesn't see.
    await trusted.delete("/apps/api_notes/types/project/items/Work?force=true").expect(403);
    const all = await everyType(notesId, { read: true, write: true, changeMine: true });
    const allButFeed = as(await make("all-but-feed", [...all.filter((g) => g.typeId !== feedType), grant({ typeId: feedType, read: true })]));
    const refused = await allButFeed.delete("/apps/api_notes/types/project/items/Work?force=true").expect(403);
    expect(JSON.stringify(refused.body)).toContain("each of the App's types");
    // Write on each of the App's types is enough, whatever else the token holds.
    const everything = as(await make("everything", [...all, { appId: secretId, typeId: thingType, read: true }]));
    await everything.delete("/apps/api_notes/types/project/items/Work?force=true").expect(204);
  });

  it("doesn't ask for a required field the token can't write: a file, or a field of mine without changeMine", async () => {
    const writer = as(await make("scanner", [grant({ typeId: scanType, read: true, write: true })]));
    const added = (await writer.post("/apps/api_notes/types/scan/items", { values: { name: "Letter" } }).expect(201)).body as PublicItemView;
    expect(added.key).toBe("Letter");
    await writer.post("/apps/api_notes/types/scan/items", { values: {} }).expect(400);
    await writer.delete("/apps/api_notes/types/scan/items/Letter").expect(204);
  });

  it("answers a write with the key only, when the token doesn't read the type", async () => {
    const blind = as(await make("blind", [grant({ typeId: noteType, write: true })]));
    const added = (await blind.post("/apps/api_notes/types/note/items", { values: { text: "Figs" } }).expect(201)).body as unknown;
    expect(added).toEqual({ key: "Figs" });
    await blind.get("/apps/api_notes/types/note/items/Figs").expect(404);
    await blind.delete("/apps/api_notes/types/note/items/Figs").expect(204);
  });

  it("describes itself as OpenAPI 3.1, to a token only", async () => {
    const token = await make("openapi", [grant({ typeId: noteType, read: true })]);
    const document = (await as(token).get("/openapi.json").expect(200)).body as { openapi: string; paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } };
    expect(document.openapi).toBe("3.1.0");
    expect(Object.keys(document.paths)).toEqual(
      expect.arrayContaining(["/token", "/apps", "/apps/{app}/types", "/apps/{app}/types/{type}/items", "/apps/{app}/types/{type}/items/{key}"]),
    );
    expect(document.components.schemas.Values).toEqual(expect.objectContaining({ type: "object" }));
    await request(api.http).get("/api/v1/openapi.json").expect(401);
  });

  // M81-S3: every combination of rights gives exactly the expected answer
  it("gives each combination of rights exactly what it allows (generated)", async () => {
    // The type itself, another type of the same App, another App's type: only the first reaches the notes.
    type Scope = "type" | "sibling" | "other";
    const combos: { scope: Scope; read: boolean; write: boolean; changeMine: boolean }[] = [];
    for (const scope of ["type", "sibling", "other"] as Scope[])
      for (const read of [false, true])
        for (const write of [false, true])
          for (const changeMine of write ? [false, true] : [false]) if (read || write) combos.push({ scope, read, write, changeMine });

    let n = 0;
    for (const combo of combos) {
      const appId = combo.scope === "other" ? secretId : notesId;
      const typeId = { type: noteType, sibling: projectType, other: thingType }[combo.scope];
      const token = as(await make(`matrix-${n++}`, [{ appId, typeId, read: combo.read, write: combo.write, changeMine: combo.changeMine }]));
      const on = combo.scope === "type";
      const reads = on && combo.read;
      const writes = on && combo.write;
      const label = JSON.stringify(combo);

      const answers = {
        list: (await token.get("/apps/api_notes/types/note/items")).status,
        get: (await token.get("/apps/api_notes/types/note/items/Apples")).status,
        add: (await token.post("/apps/api_notes/types/note/items", { values: { text: `M${n}` } })).status,
        change: (await token.patch("/apps/api_notes/types/note/items/Cheese", { values: { size: 2 } })).status,
        mine: (await token.patch("/apps/api_notes/types/note/items/Cheese", { values: { owner: "me" } })).status,
        other: (await token.get("/apps/api_secret/types/thing/items")).status,
      };
      expect([label, answers]).toEqual([
        label,
        {
          list: reads ? 200 : 404,
          get: reads ? 200 : 404,
          add: writes ? 201 : 404,
          change: writes ? 200 : 404,
          mine: writes ? (combo.changeMine ? 200 : 403) : 404,
          // The other App: its type of mine, read with a read grant on it, never through the notes' grants.
          other: combo.scope === "other" && combo.read ? 200 : 404,
        },
      ]);
      if (writes) await agent.delete(`/api/apps/${notesId}/pages/note/M${n}`).expect(204);
    }
  });
});
