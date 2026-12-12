import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { type CompiledDefinition, type CompilePipelineResponse, type PipelineDetailView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import type request from "supertest";
import { createTestApp, type TestApp } from "./support/test-app";
import { inApp } from "./support/in-app";

const READ = (document: string, agentDocuments: string) => `title: Read CV
trigger: manual
policy:
  allowedDomains: [jobs.example]
steps:
  - id: cv
    type: file.read
    with: { document: ${document} }
  - id: agent
    type: browser.agent
    with: { url: "https://jobs.example/apply", goal: Read the form, documents: [${agentDocuments}] }
`;

// M74-T6b2: a pipeline names stored documents by acronym; a saved version holds them by id
describe("documents by acronym in pipelines", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;

  beforeAll(async () => {
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    await db.client.pipeline.deleteMany();
    // M77-T3c1: the small Apps its pipelines were saved in.
    await db.client.app.deleteMany({ where: { kind: "USER" } });
    await db.client.document.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
  });

  const held = async (pipelineId: string) => {
    const { currentVersionId } = await db.client.pipeline.findUniqueOrThrow({ where: { pipelineId } });
    const version = await db.client.pipelineVersion.findUniqueOrThrow({ where: { pipelineVersionId: currentVersionId! } });
    return (version.definition as unknown as CompiledDefinition).refs?.documents;
  };

  it("a saved version holds the documents it names by id", async () => {
    const cv = await db.client.document.create({ data: { userId, acronym: "cv_main", title: "CV" } });
    const letter = await db.client.document.create({ data: { userId, acronym: "letter", title: "Letter" } });
    const saved = (await agent.post("/api/pipelines").send(inApp(READ("cv_main", "cv_main, letter"))).expect(201)).body as PipelineDetailView;
    expect(await held(saved.pipelineId)).toEqual({ cv_main: cv.documentId, letter: letter.documentId });
  });

  // Decided 2026-12-09: an example names a document before it is uploaded (Tenders: company_profile), so the save goes
  // through; the version holds none for it, and a run takes the user's of that acronym then.
  it("one the user hasn't got yet is a warning, held by none; another user's of that acronym isn't the user's", async () => {
    const cv = await db.client.document.create({ data: { userId, acronym: "cv_main", title: "CV" } });
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      await db.client.document.create({ data: { userId: other.userId, acronym: "profile", title: "Profile" } });
      const compiled = (await agent.post("/api/pipelines/compile").send({ source: READ("profile", "cv_main, nope") }).expect(200)).body as CompilePipelineResponse;
      expect(compiled.result.ok && compiled.result.warnings).toEqual([
        { path: "steps[0].with.document", message: 'You have no document "profile" yet: upload it before a run uses it' },
        { path: "steps[1].with.documents[1]", message: 'You have no document "nope" yet: upload it before a run uses it' },
      ]);
      const saved = (await agent.post("/api/pipelines").send(inApp(READ("profile", "cv_main, nope"))).expect(201)).body as PipelineDetailView;
      expect(await held(saved.pipelineId)).toEqual({ cv_main: cv.documentId });
    } finally {
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });
});
