import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import sharp from "sharp";
import {
  appFileOrphans,
  detectFile,
  FileProblem,
  forVision,
  ID_NAME,
  insideRoot,
  readStored,
  removeStored,
  safeName,
  storeFile,
  sweepOrphans,
  type OrphanPlace,
} from "./index";

const PDF = Buffer.from("%PDF-1.4\n% made up\n%%EOF\n");

// M46-U1: files checked by content, stored with a thumbnail, made small for the LLM
describe("App files", () => {
  let root: string;
  let photo: Buffer;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "storm-files-"));
    photo = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: { r: 10, g: 90, b: 160 } } })
      .jpeg()
      .withMetadata({ exif: { IFD0: { Copyright: "made up" } } })
      .toBuffer();
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("tells a file by its content, never by its name", () => {
    expect(detectFile(photo, "receipt.pdf", "image")).toEqual({ mime: "image/jpeg", extension: ".jpg", image: true });
    expect(detectFile(PDF, "receipt.pdf", "file")).toEqual({ mime: "application/pdf", extension: ".pdf", image: false });
    expect(detectFile(PDF, "receipt.pdf", "image")).toEqual({ problem: "Only a PNG, JPEG, WebP or GIF image" });
    expect(detectFile(Buffer.from("<svg><script>alert(1)</script></svg>"), "a.svg", "file")).toHaveProperty("problem");
    expect(detectFile(Buffer.from("MZ\u0090\u0000"), "a.pdf", "file")).toHaveProperty("problem");
    expect(detectFile(Buffer.from("a,b\n1,2\n"), "a.csv", "file")).toEqual({ mime: "text/csv", extension: ".csv", image: false });
    expect(detectFile(Buffer.from([0x61, 0x00]), "a.txt", "file")).toHaveProperty("problem");
  });

  it("stores an image with a small thumbnail without its metadata, and removes both", async () => {
    const stored = await storeFile(root, photo, "C:\\scans\\warranty.jpg", "image");
    expect(stored).toMatchObject({ filename: "warranty.jpg", mime: "image/jpeg", size: photo.length, path: `app-files/${stored.appFileId}.jpg` });
    expect((await readStored(root, stored.path)).equals(photo)).toBe(true);
    const thumb = await sharp(await readStored(root, stored.thumbPath!)).metadata();
    expect(thumb).toMatchObject({ format: "webp", width: 480, height: 360 });
    expect(thumb.exif).toBeUndefined();
    await removeStored(root, [stored.path, stored.thumbPath]);
    expect(await readdir(join(root, "app-files"))).toEqual([]);
    await expect(storeFile(root, Buffer.alloc(0), "a.pdf", "file")).rejects.toThrow(FileProblem);
  });

  it("makes an image small enough for the LLM, a PNG staying a PNG", async () => {
    const jpeg = await forVision(photo, "image/jpeg");
    expect(jpeg.mime).toBe("image/jpeg");
    expect(await sharp(jpeg.data).metadata()).toMatchObject({ width: 1568, height: 1176 });
    const png = await sharp({ create: { width: 200, height: 100, channels: 3, background: "#fff" } }).png().toBuffer();
    const small = await forVision(png, "image/png");
    expect(small.mime).toBe("image/png");
    expect(await sharp(small.data).metadata()).toMatchObject({ width: 200, height: 100 });
  });

  it("never reaches outside the folder", () => {
    expect(() => insideRoot(root, "../secret")).toThrow(FileProblem);
    expect(() => insideRoot(root, "/etc/passwd")).toThrow(FileProblem);
    expect(insideRoot(root, "app-files/a.pdf")).toBe(join(root, "app-files", "a.pdf"));
    expect(safeName('../../a<b>"c".pdf')).toBe("abc.pdf");
  });
});

// M72-T7e: files no row names, left when a process stopped between a file and its row.
describe("sweepOrphans", () => {
  const ID = "0b31c9ce-1f2a-4b3c-8d4e-5f6a7b8c9d0e";
  const OTHER = "1c42dadf-2a3b-4c4d-9e5f-6a7b8c9d0e1f";
  const NOW = new Date("2026-12-17T12:00:00Z");
  const DAY = 24 * 3_600_000;
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "storm-orphans-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A file, last changed `age` ms before NOW. */
  const file = async (path: string, age = 2 * DAY) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "x");
    const at = new Date(NOW.getTime() - age);
    await utimes(join(root, path), at, at);
  };
  const files = async (dir = "") => (await readdir(join(root, dir), { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).length;
  const exists = (path: string) => stat(join(root, path)).then(() => true, () => false);

  it("removes an App's files and thumbnails no row names once a day old; keeps those a row names, the younger, and others' names", async () => {
    await file(`app-files/${ID}.pdf`);
    await file(`app-files/${ID}.thumb.webp`);
    await file(`app-files/${OTHER}.png`);
    await file(`app-files/${OTHER}.thumb.webp`);
    await file(`app-files/${ID}.jpg`, DAY - 60_000);
    await file("app-files/notes.txt");
    await file(`${ID}.pdf`);
    const asked: string[][] = [];
    const place = { ...appFileOrphans({} as never), known: async (paths: string[]) => (asked.push(paths), new Set(paths.filter((p) => p.includes(OTHER)))) };

    expect(await sweepOrphans(root, place, NOW)).toBe(2);
    expect(await exists(`app-files/${ID}.pdf`)).toBe(false);
    expect(await exists(`app-files/${ID}.thumb.webp`)).toBe(false);
    for (const kept of [`app-files/${OTHER}.png`, `app-files/${OTHER}.thumb.webp`, `app-files/${ID}.jpg`, "app-files/notes.txt", `${ID}.pdf`]) {
      expect(await exists(kept)).toBe(true);
    }
    expect(asked.flat().sort()).toEqual([`app-files/${ID}.pdf`, `app-files/${ID}.thumb.webp`, `app-files/${OTHER}.png`, `app-files/${OTHER}.thumb.webp`].sort());
    expect(await sweepOrphans(root, place, new Date(NOW.getTime() + DAY))).toBe(1);
    expect(await exists("app-files")).toBe(true);
  });

  it("looks into the folders it is told, and only those; a folder it emptied goes, the one it started in stays", async () => {
    const place: OrphanPlace = {
      dir: "",
      folders: new RegExp(String.raw`^(q|(q/)?${ID_NAME})$`),
      files: new RegExp(String.raw`^(q/)?${ID_NAME}/[^/]+$`),
      known: async (paths) => new Set(paths.filter((p) => p.endsWith("kept.png"))),
    };
    await file(`${ID}/gone.png`);
    await file(`${OTHER}/gone.png`);
    await file(`${OTHER}/kept.png`);
    await file(`q/${ID}/download.pdf`);
    await file(`other/${ID}/gone.png`);
    await file(`${ID}.png`);
    await mkdir(join(root, "q", OTHER), { recursive: true });

    expect(await sweepOrphans(root, place, NOW)).toBe(3);
    expect(await exists(ID)).toBe(false);
    expect(await exists(`q/${ID}`)).toBe(false);
    expect(await exists("q")).toBe(true);
    expect(await exists(`${OTHER}/kept.png`)).toBe(true);
    expect(await exists(`other/${ID}/gone.png`)).toBe(true);
    expect(await exists(`${ID}.png`)).toBe(true);
    expect(await files()).toBe(3);
    // A folder it removed nothing from stays, empty or not (a run may be about to write into it).
    expect(await exists(`q/${OTHER}`)).toBe(true);
  });

  // M73-T5: some 2,500 file operations; 5 s wasn't always enough on CI, next to the other suites.
  it("asks about the files a batch of 500 at a time, and finds none in a folder that isn't there", async () => {
    await Promise.all(Array.from({ length: 501 }, (_, i) => file(`app-files/${ID.slice(0, -3)}${String(i).padStart(3, "0")}.pdf`)));
    const sizes: number[] = [];
    const place = { ...appFileOrphans({} as never), known: async (paths: string[]) => (sizes.push(paths.length), new Set<string>()) };
    expect(await sweepOrphans(root, place, NOW)).toBe(501);
    expect(sizes).toEqual([500, 1]);
    expect(await exists("app-files")).toBe(true);
    expect(await sweepOrphans(join(root, "missing"), place, NOW)).toBe(0);
  }, 30_000);
});
