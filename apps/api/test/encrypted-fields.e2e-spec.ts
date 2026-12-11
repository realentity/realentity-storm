import { appTypes, createPrismaConnection, dataItems, type PrismaConnection } from "@realentity/storm-db";
import { QUEUES } from "@realentity/storm-queue";
import { type AppSaveRefusal, isSealed, sealedAt, type AppDetailView, type AppEntityView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { placeOf, readItem } from "./support/type-ids";

const APP = (valueField: string) => `
title: Deploy
types:
  secret:
    key: name
    fields:
      name: { type: text, required: true }
      value: ${valueField}
      note: { type: text, mine: true }
pages:
  - list: secret
    add: true
  - form: secret
    fields: [value, note]
`;
const ENCRYPTED = APP("{ type: text, mine: true, encrypted: true }");
const PLAIN = APP("{ type: text, mine: true }");

// M52-I1 (the api's part), T3, T4: the form seals an encrypted field, no answer carries it, versions seal or refuse
describe("encrypted fields on an App's pages", () => {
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
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const create = async (source: string) => ((await agent.post("/api/apps").send({ source }).expect(201)).body as AppDetailView).appId;
  const row = async (appId: string, key: string) =>
    readItem(db.client, appId, "secret", key);

  // M74-T5b3: a sealed value belongs to its type's and field's ids: a type removed and made again with the same acronym
  // is another place, where what was sealed in the old one doesn't open.
  it("seals for the type's and field's ids: a type made again is another place", async () => {
    const appId = await create(ENCRYPTED);
    await agent.post(`/api/apps/${appId}/pages/secret`).send({ values: { name: "API_TOKEN", value: "s3cret-token" } }).expect(201);
    const old = (await row(appId, "API_TOKEN")).mine.value;
    const before = await placeOf(db.client, appId, "secret", "value");
    expect(isSealed(old) && old.$sealed.at).toBe(sealedAt({ ...before, key: "API_TOKEN" }));

    // Its data deleted, the type removed, then written again.
    const userId = (await db.client.app.findUniqueOrThrow({ where: { appId } })).userId;
    await dataItems.deleteAll(db.client, { userId }, { typeId: before.typeId });
    await agent.put(`/api/apps/${appId}`).send({ source: ENCRYPTED.replaceAll("secret", "vault") }).expect(200);
    expect((await appTypes.ids(db.client, { userId }, { kind: "app", id: appId })).tryType("secret")).toBeNull();
    await agent.put(`/api/apps/${appId}`).send({ source: ENCRYPTED }).expect(200);
    const after = await placeOf(db.client, appId, "secret", "value");
    expect(after.typeId).not.toBe(before.typeId);
    expect(isSealed(old) && old.$sealed.at).not.toBe(sealedAt({ ...after, key: "API_TOKEN" }));
  });

  it("seals what the form sets and answers only that it is set", async () => {
    const appId = await create(ENCRYPTED);
    await agent
      .post(`/api/apps/${appId}/pages/secret`)
      .send({ values: { name: "API_TOKEN", value: "s3cret-token", note: "deploy" } })
      .expect(201);
    const stored = await row(appId, "API_TOKEN");
    expect(JSON.stringify(stored)).not.toContain("s3cret-token");
    const sealed = (stored.mine).value;
    expect(isSealed(sealed) && sealed.$sealed.at).toBe(sealedAt({ ...(await placeOf(db.client, appId, "secret", "value")), key: "API_TOKEN" }));

    const page = (await agent.get(`/api/apps/${appId}/pages/secret/API_TOKEN`).expect(200)).body as AppEntityView;
    expect(page.mine).toEqual({ value: "***", note: "deploy" });
    expect(page.row.value.value).toBe("***");
    expect(page.page.form).toContainEqual(expect.objectContaining({ field: "value", encrypted: true }));
    const list = await agent.get(`/api/apps/${appId}/types/secret/entities`).expect(200);
    expect(JSON.stringify(list.body)).not.toContain("ciphertext");
    // entity.changed carries the sealed value, never the text.
    const events = await db.client.$queryRaw<{ data: unknown }[]>`SELECT data FROM pgboss.job`;
    expect(JSON.stringify(events)).not.toContain("s3cret-token");
  });

  it("replaces it, tells a change only when it differs, and clears it", async () => {
    const appId = await create(ENCRYPTED);
    await agent
      .post(`/api/apps/${appId}/pages/secret`)
      .send({ values: { name: "API_TOKEN", value: "one" } })
      .expect(201);
    const url = `/api/apps/${appId}/pages/secret/API_TOKEN/values`;
    await db.client.$executeRaw`DELETE FROM pgboss.job`;
    await agent
      .put(url)
      .send({ values: { value: "one" } })
      .expect(200);
    expect(await db.client.$queryRaw<unknown[]>`SELECT 1 FROM pgboss.job WHERE name = ${QUEUES.events}`).toEqual([]);
    await agent
      .put(url)
      .send({ values: { value: "two" } })
      .expect(200);
    expect(await db.client.$queryRaw<unknown[]>`SELECT 1 FROM pgboss.job WHERE name = ${QUEUES.events}`).toHaveLength(1);
    const cleared = (
      await agent
        .put(url)
        .send({ values: { value: null } })
        .expect(200)
    ).body as AppEntityView;
    expect(cleared.mine).toEqual({});
  });

  it("a field with a value can't become encrypted, nor stop being it: a save never changes data (M72-T7e)", async () => {
    const appId = await create(PLAIN);
    await agent
      .post(`/api/apps/${appId}/pages/secret`)
      .send({ values: { name: "API_TOKEN", value: "was-plain" } })
      .expect(201);
    const set = (value: string | null) => agent.put(`/api/apps/${appId}/pages/secret/API_TOKEN/values`).send({ values: { value } }).expect(200);
    const refused = async (source: string) => {
      const before = await row(appId, "API_TOKEN");
      const { errors } = (await agent.put(`/api/apps/${appId}`).send({ source }).expect(409)).body as AppSaveRefusal;
      expect(errors).toEqual([{ path: "secret.value", message: "can't change like this: 1 item has a value. Add a new field instead" }]);
      expect(await row(appId, "API_TOKEN")).toEqual(before);
    };
    await refused(ENCRYPTED);
    await set(null);
    await agent.put(`/api/apps/${appId}`).send({ source: ENCRYPTED }).expect(200);

    await set("a-secret");
    expect(isSealed(((await row(appId, "API_TOKEN")).mine).value)).toBe(true);
    await refused(PLAIN);
    await set(null);
    await agent.put(`/api/apps/${appId}`).send({ source: PLAIN }).expect(200);
  });
});
