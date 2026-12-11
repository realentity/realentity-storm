import { createPrismaConnection, type PrismaConnection } from "@realentity/storm-db";
import { defaultCatalog, type FormFile } from "@realentity/storm-steps";
import { TestEnvironment } from "@realentity/storm-testing";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocumentStore } from "../src/browser/document-store";
import { PipelineRunner } from "../src/runner/pipeline-runner";
import { ExecutorRegistry, NO_ATTENTION, type StepContext } from "../src/runner/step-executor";
import { FileReadStep } from "../src/steps/file-steps";
import { sha, storeDocument } from "./support/documents";
import { createVersion } from "./support/test-steps";

const text = (content: string) => Buffer.from(content);

// M74-T6b2: a step takes the stored documents its version holds by id (file.read here; browser.mapForm and browser.agent
// attach through the same store): a document deleted since stops it, though another has its acronym now; a version
// from before holds none and names them by acronym. An approved file is the exact one, by its id and SHA-256.
describe("the document steps take the documents their version holds by id", () => {
  let db: PrismaConnection;
  let userId: string;
  let documentsDir: string;
  let store: DocumentStore;
  let read: FileReadStep;

  beforeAll(async () => {
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
    documentsDir = await mkdtemp(join(tmpdir(), "storm-documents-"));
    store = new DocumentStore(documentsDir);
    read = new FileReadStep(db.client, undefined, store);
  });

  afterEach(async () => {
    await db.client.run.deleteMany();
    await db.client.pipeline.deleteMany();
    await db.client.document.deleteMany();
  });

  afterAll(async () => {
    await rm(documentsDir, { recursive: true, force: true });
    await db.close();
  });

  const context = (documentIds?: Record<string, string>): StepContext => ({
    runId: randomUUID(),
    userId,
    pipelineId: randomUUID(),
    stepId: "s",
    stepKey: "s",
    itemIndex: null,
    dryRun: false,
    recordUsage: () => undefined,
    attention: NO_ATTENTION,
    ...(documentIds ? { documentIds } : {}),
  });
  const readDocument = (acronym: string, documentIds?: Record<string, string>) =>
    read.execute({ document: acronym, maxChars: 1000 }, context(documentIds)) as Promise<{ text: string; document: string; documentFileId: string }>;

  it("reads the current file of the document its version holds", async () => {
    await storeDocument(db.client, userId, documentsDir, "cv_main", "cv-old.txt", text("old CV"));
    const { document, file } = await storeDocument(db.client, userId, documentsDir, "cv_main", "cv.txt", text("new CV"));
    expect(await readDocument("cv_main", { cv_main: document.documentId })).toMatchObject({
      text: "new CV",
      document: "cv_main",
      documentFileId: file.documentFileId,
    });
  });

  it("a run takes the ids its saved version holds", async () => {
    const runner = new PipelineRunner(db.client, defaultCatalog(), new ExecutorRegistry([read]));
    const { document: held } = await storeDocument(db.client, userId, documentsDir, "cv_main", "cv.txt", text("held CV"));
    const versionId = await createVersion(db.client, userId, "title: Read CV\nsteps:\n  - id: cv\n    type: file.read\n    with: { document: cv_main }\n");
    await db.client.document.delete({ where: { documentId: held.documentId } });
    await storeDocument(db.client, userId, documentsDir, "cv_main", "cv.txt", text("another CV"));
    const runId = await runner.start(versionId, { trigger: "manual" });
    expect(await runner.advance(runId)).toBe("FAILED");
    expect((await db.client.step.findFirstOrThrow({ where: { runId, stepKey: "cv" } })).error).toMatch('There is no document "cv_main" any more');
  });

  it("a document deleted since stops it, though another has its acronym now", async () => {
    const { document: held } = await storeDocument(db.client, userId, documentsDir, "cv_main", "cv.txt", text("held CV"));
    await db.client.document.delete({ where: { documentId: held.documentId } });
    await storeDocument(db.client, userId, documentsDir, "cv_main", "cv.txt", text("another CV"));
    await expect(readDocument("cv_main", { cv_main: held.documentId })).rejects.toThrow('There is no document "cv_main" any more');
  });

  it("a document whose file was removed stops it, saying so", async () => {
    const { document } = await storeDocument(db.client, userId, documentsDir, "cv_main", "cv.txt", text("CV"));
    await db.client.documentFile.updateMany({ where: { documentId: document.documentId }, data: { replacedAt: new Date() } });
    await expect(readDocument("cv_main", { cv_main: document.documentId })).rejects.toThrow('The document "cv_main" has no file');
  });

  it("a version from before holds none: the user's document of that acronym; none of the user's stops it", async () => {
    await storeDocument(db.client, userId, documentsDir, "cv_main", "cv.txt", text("my CV"));
    expect(await readDocument("cv_main")).toMatchObject({ text: "my CV", document: "cv_main" });
    await expect(readDocument("letter")).rejects.toThrow('There is no document "letter" any more');
    // Another user's of that acronym is none of the user's.
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      await storeDocument(db.client, other.userId, documentsDir, "letter", "letter.txt", text("their letter"));
      await expect(readDocument("letter")).rejects.toThrow('There is no document "letter" any more');
    } finally {
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });

  it("an approved file is the exact one: another file's id, another SHA-256 or another user's file is refused", async () => {
    const { file: older } = await storeDocument(db.client, userId, documentsDir, "cv_main", "cv-1.txt", text("CV one"));
    const { file: current } = await storeDocument(db.client, userId, documentsDir, "cv_main", "cv-2.txt", text("CV two"));
    const approved: FormFile = { key: "#cv", document: "cv_main", documentFileId: older.documentFileId, sha256: sha(text("CV one")), filename: "cv-1.txt" };
    // The one approved, though replaced since: as it was.
    expect((await store.approvedFile(db.client, { userId }, approved)).buffer.toString()).toBe("CV one");
    await expect(store.approvedFile(db.client, { userId }, { ...approved, documentFileId: current.documentFileId })).rejects.toThrow(
      `The document "cv_main" isn't the one you approved`,
    );
    await expect(store.approvedFile(db.client, { userId }, { ...approved, sha256: sha(text("CV two")) })).rejects.toThrow(
      `The document "cv_main" isn't the one you approved`,
    );
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      const { file: theirs } = await storeDocument(db.client, other.userId, documentsDir, "cv_main", "cv-1.txt", text("CV one"));
      await expect(store.approvedFile(db.client, { userId }, { ...approved, documentFileId: theirs.documentFileId })).rejects.toThrow(
        `The document "cv_main" isn't the one you approved`,
      );
    } finally {
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });
});
