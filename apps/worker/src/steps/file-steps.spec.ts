import { type PrismaClient } from "@realentity/storm-db";
import { defaultCatalog } from "@realentity/storm-steps";
import { type ArtifactStore } from "../browser/artifact-store";
import { type DocumentStore } from "../browser/document-store";
import { NO_ATTENTION, type StepContext } from "../runner/step-executor";
import { type AppFileStore } from "./app-file-steps";
import { FileReadStep, textOf } from "./file-steps";

const context: StepContext = {
  runId: "r",
  userId: "u",
  pipelineId: "p",
  stepId: "s",
  stepKey: "read",
  itemIndex: null,
  dryRun: false,
  recordUsage: () => undefined,
  attention: NO_ATTENTION,
};

const prisma = {} as PrismaClient;
const NOTES = Buffer.from("Line one\r\nLine two\r\n\r\n");

const documents = {
  read: (_prisma: unknown, _context: unknown, acronym: string) =>
    Promise.resolve({
      file: { key: "", document: acronym, documentFileId: "df-1", filename: "notes.txt", sha256: "aa11" },
      mimeType: "text/plain",
      buffer: NOTES,
    }),
} as unknown as DocumentStore;

const artifacts = {
  readDownload: (_prisma: unknown, _userId: string, artifactId: string) =>
    Promise.resolve({ name: `${artifactId}.md`, mime: "application/octet-stream", sha256: "bb22", content: Buffer.from("# Notes") }),
} as unknown as ArtifactStore;

/** An App entity's file: the receipt's row (its mime given) and its content. */
const appFiles = (mime: string) =>
  ({
    read: () => Promise.resolve({ row: { filename: "receipt.txt", mime, sha256: "cc33" }, content: Buffer.from("Total 12.40") }),
  }) as unknown as AppFileStore;

const read = (step: FileReadStep, raw: Record<string, unknown>) =>
  step.execute(defaultCatalog().get("file.read")!.input.parse(raw), context);

describe("file.read", () => {
  it("reads one file: none, or two at once, is refused", async () => {
    const step = new FileReadStep(prisma, artifacts, documents, appFiles("text/plain"));
    const one = "file.read reads one file: give document, artifact or file";
    await expect(read(step, {})).rejects.toThrow(one);
    await expect(read(step, { document: "cv_main", artifact: "8f0c9a52-1d6e-4c8b-9a3f-2b7e5d4c1a90" })).rejects.toThrow(one);
    await expect(read(step, { document: "cv_main", file: null })).rejects.toThrow(one);
  });

  it("a document, a download or an App's file it isn't given the store for is refused", async () => {
    const step = new FileReadStep(prisma);
    await expect(read(step, { document: "cv_main" })).rejects.toThrow("The user's documents aren't available here");
    await expect(read(step, { artifact: "8f0c9a52-1d6e-4c8b-9a3f-2b7e5d4c1a90" })).rejects.toThrow("Downloads aren't available here");
    await expect(read(step, { file: { fileId: "f" } })).rejects.toThrow("An App's files aren't available here");
  });

  it("names the file it read: the document's file, the download, or the App's file", async () => {
    const step = new FileReadStep(prisma, artifacts, documents, appFiles("text/plain"));
    expect(await read(step, { document: "cv_main" })).toStrictEqual({
      filename: "notes.txt",
      mime: "text/plain",
      sha256: "aa11",
      document: "cv_main",
      documentFileId: "df-1",
      artifactId: null,
      text: "Line one\nLine two",
      truncated: false,
    });
    const artifactId = "8f0c9a52-1d6e-4c8b-9a3f-2b7e5d4c1a90";
    expect(await read(step, { artifact: artifactId })).toStrictEqual({
      filename: `${artifactId}.md`,
      mime: "application/octet-stream",
      sha256: "bb22",
      document: null,
      documentFileId: null,
      artifactId,
      text: "# Notes",
      truncated: false,
    });
    expect(await read(step, { file: { fileId: "f" } })).toStrictEqual({
      filename: "receipt.txt",
      mime: "text/plain",
      sha256: "cc33",
      document: null,
      documentFileId: null,
      artifactId: null,
      text: "Total 12.40",
      truncated: false,
    });
  });

  it("an entity with no file there, or an image, is refused", async () => {
    await expect(read(new FileReadStep(prisma, undefined, undefined, appFiles("text/plain")), { file: null })).rejects.toThrow(
      "The entity has no file there",
    );
    await expect(read(new FileReadStep(prisma, undefined, undefined, appFiles("image/jpeg")), { file: { fileId: "f" } })).rejects.toThrow(
      "receipt.txt is an image: llm.extract's files reads what it shows",
    );
  });

  it("gives at most maxChars of the text, saying it cut it", async () => {
    const long = {
      read: () =>
        Promise.resolve({ file: { filename: "long.txt", sha256: "dd44" }, mimeType: "text/plain", buffer: Buffer.from("x".repeat(150)) }),
    };
    const step = new FileReadStep(prisma, undefined, long as unknown as DocumentStore);
    expect(await read(step, { document: "cv_main", maxChars: 100 })).toMatchObject({ text: "x".repeat(100), truncated: true });
    expect(await read(step, { document: "cv_main", maxChars: 150 })).toMatchObject({ text: "x".repeat(150), truncated: false });
  });
});

describe("textOf", () => {
  it("reads a file by its type or its name; a PDF by its content, and says when it can't parse one", async () => {
    await expect(textOf("text/csv", Buffer.from("a,b"), "data")).resolves.toBe("a,b");
    await expect(textOf("application/octet-stream", Buffer.from('{"a":1}'), "DATA.JSON")).resolves.toBe('{"a":1}');
    await expect(textOf("application/octet-stream", Buffer.from("%PDF-1.4 not really"), "scan.bin")).rejects.toThrow(
      /^The PDF couldn't be read: ./,
    );
    await expect(textOf("application/zip", Buffer.from("PK"), "bundle.zip")).rejects.toThrow(
      "bundle.zip is a application/zip file: only text files, PDFs and Word documents (.docx) can be read",
    );
  });
});
