import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { credentialAt, isSealed, type AppDetailView, type AppEntityView, type AppListView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { placeOf, saveItems } from "./support/type-ids";

const APP = `
title: Lockbox refs
types:
  project:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
  entry:
    mine: true
    key: id
    titleField: name
    fields:
      id: { type: text, auto: true }
      name: { type: text, required: true }
      project: { type: ref, to: project, required: true }
pages:
  - list: entry
    filters: [project]
  - view: project
    related:
      - { type: entry, by: project, add: true }
`;

// M55-I1: a ref saved only to an entity that is there; a list filtered by it; what points at an entity, before deleting it
describe("references between an App's types", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let appId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    appId = ((await agent.post("/api/apps").send({ source: APP }).expect(201)).body as AppDetailView).appId;
    for (const name of ["Acme", "Globex"]) await agent.post(`/api/apps/${appId}/pages/project`).send({ values: { name } }).expect(201);
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const add = (values: Record<string, unknown>) => agent.post(`/api/apps/${appId}/pages/entry`).send({ values });

  it("saves a ref only to one that is there, and filters a list by it, its choices the projects", async () => {
    const refused = await add({ name: "DB", project: "Initech" }).expect(400);
    expect((refused.body as { errors: unknown[] }).errors).toEqual([{ path: "project", message: "isn't one of the Projects" }]);
    await add({ name: "DB", project: "Acme" }).expect(201);
    await add({ name: "LOG", project: "Globex" }).expect(201);

    const list = (
      await agent
        .get(`/api/apps/${appId}/pages/entry`)
        .query({ filter: JSON.stringify({ project: "Acme" }) })
        .expect(200)
    ).body as AppListView;
    expect(list.rows.map((r) => r.value.name)).toEqual(["DB"]);
    expect(list.page.filters).toEqual([
      expect.objectContaining({
        field: "project",
        ref: "project",
        values: [
          { value: "Acme", label: "Acme" },
          { value: "Globex", label: "Globex" },
        ],
      }),
    ]);
  });

  // M76-T4: a related list's filters drawn by their fields' controls, their sources over the ones pointing here.
  it("gives a related list's filters by control and what their sources return, over the ones pointing at it", async () => {
    const crew = ((await agent
      .post("/api/apps")
      .send({
        source: `title: Crew
types:
  person:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
      active: { type: yesno }
  project:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
  task:
    mine: true
    key: id
    titleField: title
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      project: { type: ref, to: project, required: true }
      tags: { type: list, of: text, control: chips }
      due: { type: date, control: calendar }
      owner: { type: ref, to: person, control: { select: { where: [{ field: active, op: eq, value: true }], sort: -name } } }
pages:
  - view: project
    related:
      - { type: task, by: project, filters: [tags, due, owner] }
`,
      })
      .expect(201)).body as AppDetailView).appId;
    const save = (type: string, values: Record<string, unknown>) => agent.post(`/api/apps/${crew}/pages/${type}`).send({ values }).expect(201);
    await save("person", { name: "Ann", active: true });
    await save("person", { name: "Bob", active: true });
    await save("person", { name: "Cid", active: false });
    for (const name of ["Roof", "Barn"]) await save("project", { name });
    await save("task", { title: "Tiles", project: "Roof", tags: "home\nurgent", due: "2026-12-01" });
    await save("task", { title: "Gutter", project: "Roof", tags: "home", due: "2026-12-01" });
    await save("task", { title: "Doors", project: "Barn", tags: "farm", due: "2026-12-05" });
    // A removed one isn't counted.
    await saveItems(db.client, crew, "task", [{ key: "gone", value: { id: "gone", title: "Gone", project: "Roof", tags: ["old"], due: "2026-12-09" }, removedAt: new Date() }]);

    const page = (await agent.get(`/api/apps/${crew}/pages/project/Roof`).expect(200)).body as AppEntityView;
    const [related] = page.page.related;
    expect(related.filters.map((f) => [f.field, f.control, f.multiple, f.source])).toEqual([
      ["tags", "chips", true, "filter0"],
      ["due", "calendar", false, "filter1"],
      ["owner", "dropdown", false, "filter2"],
    ]);
    // Only Roof's tasks counted; the select's data items narrowed and in its sort.
    expect(page.relatedSources).toEqual([
      {
        filter0: { kind: "values", field: "tags", values: [expect.objectContaining({ value: "home", count: 2 }), expect.objectContaining({ value: "urgent", count: 1 })] },
        filter1: { kind: "values", field: "due", values: [expect.objectContaining({ value: "2026-12-01", count: 2 })] },
        filter2: { kind: "items", items: [{ id: "Bob", label: "Bob" }, { id: "Ann", label: "Ann" }] },
      },
    ]);
    // A related list without filters reads nothing.
    expect(((await agent.get(`/api/apps/${appId}/pages/project/Acme`).expect(200)).body as AppEntityView).relatedSources).toEqual([{}]);
  });

  it("says what points at an entity, and deletes it only when asked again", async () => {
    await add({ name: "DB", project: "Acme" }).expect(201);
    await add({ name: "LOG", project: "Acme" }).expect(201);
    const page = (await agent.get(`/api/apps/${appId}/pages/project/Acme`).expect(200)).body as AppEntityView;
    expect(page.referencedBy).toEqual([{ type: "entry", label: "Entry", count: 2 }]);
    expect(page.page.related).toEqual([expect.objectContaining({ type: "entry", by: "project" })]);

    const refused = await agent.delete(`/api/apps/${appId}/pages/project/Acme`).expect(409);
    expect((refused.body as { message: string }).message).toBe("2 Entrys point at it");
    await agent.delete(`/api/apps/${appId}/pages/project/Acme`).query({ force: "true" }).expect(204);
    await agent.delete(`/api/apps/${appId}/pages/project/Globex`).expect(204);
  });
});

const PATHS_APP = `
title: Lockbox paths
types:
  project:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
  path:
    mine: true
    key: id
    titleField: name
    fields:
      id: { type: text, auto: true }
      project: { type: ref, to: project, required: true }
      name: { type: text, required: true }
  entry:
    mine: true
    key: id
    titleField: name
    fields:
      id: { type: text, auto: true }
      name: { type: text, required: true }
      kind: { type: enum, values: [variable, secret], required: true }
      project: { type: ref, to: project, required: true }
      path: { type: ref, to: path, match: project, required: true }
      value: { type: longtext, required: true, when: { kind: variable } }
  bundle:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
      project: { type: ref, to: project, required: true }
      paths: { type: list, of: ref, to: path, match: project, required: true }
pages:
  - list: entry
    search: [name, path]
`;

// M56-I1: a ref among the ones matching another field, a list of refs, refs named by title, a field required by `when`
describe("matching refs and lists of refs", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let appId: string;
  const paths: Record<string, string> = {};

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    appId = ((await agent.post("/api/apps").send({ source: PATHS_APP }).expect(201)).body as AppDetailView).appId;
    for (const name of ["Acme", "Globex"]) await agent.post(`/api/apps/${appId}/pages/project`).send({ values: { name } }).expect(201);
    for (const [project, name] of [
      ["Acme", "/api"],
      ["Acme", "/_backend"],
      ["Globex", "/web"],
    ]) {
      const added = (await agent.post(`/api/apps/${appId}/pages/path`).send({ values: { project, name } }).expect(201))
        .body as AppEntityView;
      paths[name] = added.row.key;
    }
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const add = (type: string, values: Record<string, unknown>) => agent.post(`/api/apps/${appId}/pages/${type}`).send({ values });

  it("takes a path of the entry's project only, names it by its title, and asks for a value only of a variable", async () => {
    const other = await add("entry", { name: "DB", kind: "secret", project: "Acme", path: paths["/web"] }).expect(400);
    expect((other.body as { errors: unknown[] }).errors).toEqual([{ path: "path", message: "isn't one of this project's Paths" }]);
    const noValue = await add("entry", { name: "LOG", kind: "variable", project: "Acme", path: paths["/api"] }).expect(400);
    expect((noValue.body as { errors: unknown[] }).errors).toEqual([{ path: "value", message: "is required" }]);
    // A secret isn't asked for a variable's value.
    const db = (await add("entry", { name: "DB", kind: "secret", project: "Acme", path: paths["/api"] }).expect(201)).body as AppEntityView;
    expect(db.row.titles).toEqual({ project: "Acme", path: "/api" });

    // Its project changed, the path it has isn't of it.
    const moved = await agent
      .put(`/api/apps/${appId}/pages/entry/${db.row.key}/values`)
      .send({ values: { project: "Globex" } })
      .expect(400);
    expect((moved.body as { errors: unknown[] }).errors).toEqual([{ path: "path", message: "isn't one of this project's Paths" }]);

    const found = (await agent.get(`/api/apps/${appId}/pages/entry`).query({ q: "/api" }).expect(200)).body as AppListView;
    expect(found.rows.map((r) => r.value.name)).toEqual(["DB"]);
  });

  it("keeps a bundle's paths in order, each its project's, and counts it as pointing at each", async () => {
    const other = await add("bundle", { name: "b", project: "Acme", paths: `${paths["/_backend"]}\n${paths["/web"]}` }).expect(400);
    expect((other.body as { errors: unknown[] }).errors).toEqual([{ path: "paths", message: "isn't one of this project's Paths" }]);
    const bundle = (await add("bundle", { name: "b", project: "Acme", paths: [paths["/_backend"], paths["/api"]] }).expect(201))
      .body as AppEntityView;
    expect(bundle.row.value.paths).toEqual([paths["/_backend"], paths["/api"]]);
    expect(bundle.row.titles).toEqual({ project: "Acme", paths: "/_backend, /api" });

    const path = (await agent.get(`/api/apps/${appId}/pages/path/${paths["/api"]}`).expect(200)).body as AppEntityView;
    expect(path.referencedBy).toEqual([{ type: "bundle", label: "Bundle", count: 1 }]);
  });
});

const OWNERS_APP = `
title: Lockbox owners
types:
  owner:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
      token: { type: credential, for: api.github.com, required: true }
`;

// M57-I2: a credential field: one of the user's, allowed on its host; shown by name; a handle to pipelines, never its id
describe("credential fields", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let appId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
  });

  beforeEach(async () => {
    appId = ((await agent.post("/api/apps").send({ source: OWNERS_APP }).expect(201)).body as AppDetailView).appId;
  });

  afterEach(async () => {
    await db.client.app.deleteMany();
    await db.client.credential.deleteMany();
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const credential = async (name: string, host: string) =>
    (
      (
        await agent
          .post("/api/credentials")
          .send({ name, allowedHosts: [host], kind: "API_KEY", secret: "made-up-token" })
          .expect(201)
      ).body as {
        credentialId: string;
      }
    ).credentialId;

  it("takes one of the user's credentials allowed on its host, names it, and tells pipelines a handle to it", async () => {
    const elsewhere = await credential("elsewhere", "example.com");
    const github = await credential("acme-github", "api.github.com");
    const add = (token: string) => agent.post(`/api/apps/${appId}/pages/owner`).send({ values: { name: "acme", token } });

    const wrongHost = await add(elsewhere).expect(400);
    expect((wrongHost.body as { errors: unknown[] }).errors).toEqual([
      { path: "token", message: "elsewhere isn't allowed on api.github.com" },
    ]);
    const unknown = await add("0b7e3c2a-1f4d-4c1e-9a7b-2d5e6f708192").expect(400);
    expect((unknown.body as { errors: unknown[] }).errors).toEqual([{ path: "token", message: "isn't one of your credentials" }]);

    const owner = (await add(github).expect(201)).body as AppEntityView;
    expect(owner.row.titles).toEqual({ token: "acme-github" });
    const list = (await agent.get(`/api/apps/${appId}/pages/owner`).expect(200)).body as AppListView;
    expect(list.rows[0].titles).toEqual({ token: "acme-github" });

    // entity.changed holds a sealed handle, never the credential's id (nor its value).
    const events = await db.client.$queryRaw<{ data: unknown }[]>`SELECT data FROM pgboss.job WHERE name = 'pipeline-events'`;
    const told = JSON.stringify(events);
    expect(told).toContain("$sealed");
    expect(told).not.toContain(github);
    expect(told).not.toContain("made-up-token");
    // M74-T5b3: sealed for its data item and field, by their ids.
    const handle = events.map((e) => (e.data as { data?: { item?: { token?: unknown } } }).data?.item?.token).find((t) => isSealed(t));
    expect(isSealed(handle) && handle.$sealed.at).toBe(credentialAt({ ...(await placeOf(db.client, appId, "owner", "token")), key: "acme" }));
  });
});
