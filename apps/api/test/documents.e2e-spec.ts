import { createPrismaConnection, documents, type PrismaConnection } from "@realentity/storm-db";
import { type DocumentView, type SettingsView } from "@realentity/storm-shared";
import { TestEnvironment } from "@realentity/storm-testing";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type request from "supertest";
import { DocumentsService } from "../src/documents/documents.service";
import { PrismaService } from "../src/database/prisma.service";
import { createTestApp, type TestApp } from "./support/test-app";

const PDF = Buffer.from("%PDF-1.4\n% my CV\n%%EOF\n");

// M10: the user's documents (what forms may attach) and their profile (what forms are filled from)
// M74-T6b2: a document is its identity (acronym, title); its files are versions, the current one the newest not replaced
describe("documents and profile", () => {
  let api: TestApp;
  let agent: ReturnType<typeof request.agent>;
  let db: PrismaConnection;
  let userId: string;
  let documentsDir: string;

  beforeAll(async () => {
    documentsDir = await mkdtemp(join(tmpdir(), "storm-api-documents-"));
    process.env.DOCUMENTS_DIR = documentsDir;
    api = await createTestApp();
    agent = await api.signedIn();
    db = createPrismaConnection();
    userId = (await db.client.user.findUniqueOrThrow({ where: { email: TestEnvironment.ADMIN_EMAIL } })).userId;
  });

  afterEach(async () => {
    await db.client.document.deleteMany();
    await db.client.userSetting.deleteMany();
  });

  afterAll(async () => {
    await db.close();
    await api.close();
    delete process.env.DOCUMENTS_DIR;
    await rm(documentsDir, { recursive: true, force: true });
  });

  /** M74-T6b2: multipart, `title` and `acronym` as given. */
  const upload = (fields: { title?: string; acronym?: string }, content: Buffer, filename: string) => {
    let call = agent.post("/api/documents");
    if (fields.title !== undefined) call = call.field("title", fields.title);
    if (fields.acronym !== undefined) call = call.field("acronym", fields.acronym);
    return call.attach("file", content, filename);
  };
  const list = async () => (await agent.get("/api/documents").expect(200)).body as DocumentView[];

  it("stores a new document by its content, its acronym made from its title", async () => {
    const made = (await upload({ title: "CV (main)" }, PDF, "Ana Petrova CV.pdf").expect(201)).body as DocumentView;
    expect(made).toMatchObject({ acronym: "cv_main", title: "CV (main)", file: { filename: "Ana Petrova CV.pdf", mime: "application/pdf", size: PDF.length } });
    expect(made.file?.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Another with the same title: its acronym is made free.
    expect(((await upload({ title: "CV main" }, PDF, "cv.pdf").expect(201)).body as DocumentView).acronym).toBe("cv_main_2");
    expect((await list()).map((d) => [d.title, d.acronym, d.file?.filename])).toEqual([
      ["CV (main)", "cv_main", "Ana Petrova CV.pdf"],
      ["CV main", "cv_main_2", "cv.pdf"],
    ]);
  });

  it("a new document with the acronym chosen; one not an acronym is a 400, and a title is needed", async () => {
    expect(((await upload({ title: "Company", acronym: "company_profile" }, PDF, "p.pdf").expect(201)).body as DocumentView).acronym).toBe("company_profile");
    expect((await upload({ title: "Bad", acronym: "Company-Profile" }, PDF, "p.pdf").expect(400)).body).toMatchObject({ message: expect.stringMatching(/isn't an acronym/) as unknown });
    await upload({ acronym: "letter" }, PDF, "l.pdf").expect(400);
    await upload({}, PDF, "l.pdf").expect(400);
    expect((await list()).map((d) => d.acronym)).toEqual(["company_profile"]);
  });

  it("an acronym one of the user's documents has gives that one a new file; a free one makes a new document", async () => {
    const letter = await db.client.document.create({ data: { userId, acronym: "letter_2", title: "Letter" } });
    expect(((await upload({ title: "Letter", acronym: "letter" }, PDF, "l.pdf").expect(201)).body as DocumentView).acronym).toBe("letter");
    expect((await upload({ acronym: "letter_2" }, PDF, "l2.pdf").expect(201)).body).toMatchObject({ documentId: letter.documentId, title: "Letter" });
    expect(await db.client.document.count({ where: { userId } })).toBe(2);
  });

  it("a new file for a document by its acronym replaces its current one; the old stays downloadable for what was approved with it", async () => {
    const first = (await upload({ title: "CV" }, PDF, "Ana Petrova CV.pdf").expect(201)).body as DocumentView;
    const newer = Buffer.from("%PDF-1.4\n% my CV, 2026\n%%EOF\n");
    const second = (await upload({ acronym: "cv", title: "CV 2026" }, newer, "Ana Petrova CV 2026.pdf").expect(201)).body as DocumentView;
    expect(second).toMatchObject({ documentId: first.documentId, acronym: "cv", title: "CV 2026" });
    expect(second.file?.documentFileId).not.toBe(first.file?.documentFileId);
    expect((await list()).map((d) => d.file?.documentFileId)).toEqual([second.file?.documentFileId]);
    expect(await db.client.documentFile.findUniqueOrThrow({ where: { documentFileId: first.file!.documentFileId } })).toMatchObject({
      replacedAt: expect.any(Date) as unknown,
    });
    // Without a title the title stays.
    expect(((await upload({ acronym: "cv" }, newer, "again.pdf").expect(201)).body as DocumentView).title).toBe("CV 2026");

    // Every file stays downloadable, always as an attachment, never to open in this origin.
    const file = await agent.get(`/api/documents/files/${first.file!.documentFileId}`).buffer(true).expect(200);
    expect(Buffer.from(file.body as Buffer).equals(PDF)).toBe(true);
    expect(file.headers["content-security-policy"]).toBe("sandbox");
    expect(file.headers["content-disposition"]).toBe('attachment; filename="Ana_Petrova_CV.pdf"');
  });

  it("removing a document hides it from forms; its acronym, its files and the files on disk stay", async () => {
    const made = (await upload({ title: "CV" }, PDF, "cv.pdf").expect(201)).body as DocumentView;
    await agent.delete("/api/documents/cv").expect(204);
    expect(await list()).toEqual([]);
    const row = await db.client.documentFile.findUniqueOrThrow({ where: { documentFileId: made.file!.documentFileId } });
    expect(row.replacedAt).toBeInstanceOf(Date);
    expect(await readdir(documentsDir)).toContain(row.path);
    await agent.get(`/api/documents/files/${made.file!.documentFileId}`).expect(200);
    await agent.delete("/api/documents/cv").expect(404);
    await agent.delete("/api/documents/nothing").expect(404);
    // Uploading under it again gives it a new current file: the same document.
    const again = (await upload({ acronym: "cv" }, PDF, "cv-again.pdf").expect(201)).body as DocumentView;
    expect(again).toMatchObject({ documentId: made.documentId, acronym: "cv", file: { filename: "cv-again.pdf" } });
    expect((await list()).map((d) => d.documentId)).toEqual([made.documentId]);
  });

  it("refuses what isn't a PDF, DOCX or ODT by content, or no file", async () => {
    expect((await upload({ title: "CV" }, Buffer.from("MZ\x90\x00 not a pdf", "latin1"), "cv.pdf").expect(400)).body).toMatchObject({
      message: "Its content isn't a .pdf file",
    });
    await upload({ title: "CV" }, Buffer.from("MZ\x90\x00", "latin1"), "setup.exe").expect(400);
    await agent.post("/api/documents").field("title", "CV").expect(400);
    expect(await db.client.document.count()).toBe(0);
    expect(await db.client.documentFile.count()).toBe(0);
  });

  it("other people's documents are not the user's", async () => {
    const other = await db.client.user.create({ data: { email: `other-${Date.now()}@storm.test` } });
    try {
      const theirs = await db.client.document.create({ data: { userId: other.userId, acronym: "cv", title: "CV" } });
      const theirFile = await db.client.documentFile.create({
        data: { documentId: theirs.documentId, userId: other.userId, filename: "x.pdf", mime: "application/pdf", size: 1, sha256: "0".repeat(64), path: "x.pdf" },
      });
      expect(await list()).toEqual([]);
      await agent.get(`/api/documents/files/${theirFile.documentFileId}`).expect(404);
      await agent.delete("/api/documents/cv").expect(404);
      // Its acronym is free for the user: a new document of theirs.
      const mine = (await upload({ title: "CV", acronym: "cv" }, PDF, "cv.pdf").expect(201)).body as DocumentView;
      expect(mine.documentId).not.toBe(theirs.documentId);
      expect(await db.client.documentFile.findUniqueOrThrow({ where: { documentFileId: theirFile.documentFileId } })).toMatchObject({ replacedAt: null });
    } finally {
      await db.client.user.delete({ where: { userId: other.userId } });
    }
  });

  it("keeps the user's profile for application forms; empty clears it", async () => {
    expect(((await agent.get("/api/settings").expect(200)).body as SettingsView).profile).toBe("");
    const profile = "Ana Petrova · ana@storm.test · Sofia · notice period: 1 month";
    expect(((await agent.put("/api/settings").send({ profile }).expect(200)).body as SettingsView).profile).toBe(profile);
    expect((await db.client.userSetting.findUniqueOrThrow({ where: { userId } })).profile).toBe(profile);
    expect(((await agent.put("/api/settings").send({ profile: "  " }).expect(200)).body as SettingsView).profile).toBe("");
  });

  // M72-T7e: what an upload left when the api stopped between its file and its row, or a save that failed.
  describe("files no row names", () => {
    const DAY = 24 * 3_600_000;
    const files = async () => (await readdir(documentsDir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name).sort();
    /** A file at the top of DOCUMENTS_DIR (or within), `age` ms old. */
    const place = async (path: string, age = 2 * DAY) => {
      await mkdir(join(documentsDir, path, ".."), { recursive: true });
      await writeFile(join(documentsDir, path), PDF);
      const at = new Date(Date.now() - age);
      await utimes(join(documentsDir, path), at, at);
    };
    const ORPHAN = "0b31c9ce-1f2a-4b3c-8d4e-5f6a7b8c9d0e";

    /** The tests before leave their files (their rows go): none at the start of these. */
    const clear = async () => {
      for (const name of await files()) await rm(join(documentsDir, name));
      await rm(join(documentsDir, "app-files"), { recursive: true, force: true });
    };
    beforeEach(clear);
    afterEach(clear);

    it("go once a day old, at start and when swept; the documents' files stay, replaced ones too, and files Storm doesn't name", async () => {
      await upload({ title: "CV" }, PDF, "cv.pdf").expect(201);
      await upload({ acronym: "cv" }, PDF, "cv-2.pdf").expect(201);
      const own = await files();
      expect(own).toHaveLength(2);
      for (const name of own) await place(name);
      await place(`${ORPHAN}.pdf`);
      await place(`${ORPHAN}.odt`, DAY - 60_000);
      await place("notes.pdf");
      await place(`${ORPHAN}.exe`);
      await place(`app-files/${ORPHAN}.pdf`);
      // Another user's document names one: each user's rows are asked.
      const theirs = "1c42dadf-2a3b-4c4d-9e5f-6a7b8c9d0e1f.pdf";
      await place(theirs);
      const other = await db.client.user.create({ data: { email: "other@example.com" } });
      await db.client.document.create({
        data: { userId: other.userId, acronym: "letter", title: "Letter", files: { create: { userId: other.userId, filename: "l.pdf", mime: "application/pdf", size: 1, sha256: "0".repeat(64), path: theirs } } },
      });

      try {
        expect(await documents.files.known(db.client, { userId }, [theirs, own[0]])).toEqual(new Set([own[0]]));
        expect(await api.app.get(DocumentsService).sweepOrphans()).toBe(1);
      } finally {
        await db.client.user.delete({ where: { userId: other.userId } });
      }
      expect(await files()).toEqual([...own, theirs, `${ORPHAN}.exe`, `${ORPHAN}.odt`, "notes.pdf"].sort());
      await rm(join(documentsDir, theirs));
      expect(await readdir(join(documentsDir, "app-files"))).toEqual([`${ORPHAN}.pdf`]);

      // At start: the young one is now old.
      await place(`${ORPHAN}.odt`);
      const again = await createTestApp();
      await again.close();
      expect(await files()).toEqual([...own, `${ORPHAN}.exe`, "notes.pdf"].sort());
    });

    it("an upload whose save fails takes its file with it", async () => {
      jest.spyOn(api.app.get(PrismaService).client, "$transaction").mockRejectedValueOnce(new Error("The database went away"));
      await upload({ title: "CV" }, PDF, "cv.pdf").expect(500);
      expect(await files()).toEqual([]);
    });
  });
});
