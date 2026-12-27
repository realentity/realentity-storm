import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type CompiledDefinition, type PipelineDetailView, type TopicView } from "@realentity/storm-shared";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

const TIDY = (topics: string) => `title: Tidy
trigger: manual
steps:
  - id: tidy
    type: topic.tidy
    with: { topics: [${topics}] }
`;

// M74-T6a2: a topic has an acronym, what a pipeline names it by; a saved version holds the topics it names by id
describe("topics by acronym", () => {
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
    // M77-T3c1: the small Apps its pipelines were saved in.
    await db.client.app.deleteMany({ where: { kind: "USER" } });
    await db.client.topic.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const create = (body: Record<string, unknown>) => agent.post("/api/topics").send(body);

  it("makes one from the name, free among the user's; takes one asked for; refuses a taken, reserved or wrong one", async () => {
    expect(((await create({ name: "Acme deal" }).expect(201)).body as TopicView).acronym).toBe("acme_deal");
    expect(((await create({ name: "Acme-deal" }).expect(201)).body as TopicView).acronym).toBe("acme_deal_2");
    // "auto" and "none" are what a draft's topic says for no one topic: never a topic's.
    expect(((await create({ name: "Auto" }).expect(201)).body as TopicView).acronym).toBe("auto_2");
    expect(((await create({ name: "Billing", acronym: "invoices" }).expect(201)).body as TopicView).acronym).toBe("invoices");
    await create({ name: "Other", acronym: "invoices" }).expect(409);
    await create({ name: "Other", acronym: "none" }).expect(409);
    await create({ name: "Other", acronym: "Not-One" }).expect(400);
    // Never changed after.
    const billing = (await db.client.topic.findFirstOrThrow({ where: { acronym: "invoices" } })).topicId;
    await agent.put(`/api/topics/${billing}`).send({ acronym: "billing" }).expect(400);
    await agent.put(`/api/topics/${billing}`).send({ name: "Invoices" }).expect(200);
    expect(((await agent.get(`/api/topics/${billing}`).expect(200)).body as TopicView).acronym).toBe("invoices");
  });

  it("a saved version holds the topics it names by id; one the user hasn't got refuses the save", async () => {
    const acme = ((await create({ name: "Acme deal" }).expect(201)).body as TopicView).topicId;
    const refused = await agent.post("/api/pipelines").send(inApp(TIDY("acme_deal, nope"))).expect(400);
    expect((refused.body as { errors: unknown[] }).errors).toEqual([{ path: "steps[0].with.topics[1]", message: 'You have no topic "nope"' }]);
    const saved = (await agent.post("/api/pipelines").send(inApp(TIDY("acme_deal"))).expect(201)).body as PipelineDetailView;
    const { currentVersionId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId: saved.pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: currentVersionId! } });
    expect((version.definition as unknown as CompiledDefinition).refs?.topics).toEqual({ acme_deal: acme });
  });
});
