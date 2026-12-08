import { appFiles, apps as appResources, appTypes, Integrations, type AppFileRow, type AppPartIds } from "@realentity/storm-db";
import {
  attachFiles,
  dropRows,
  entityFileOf,
  FileProblem,
  IMAGE_MIMES,
  insideRoot,
  readStored,
  recordFile,
  releaseFiles,
  removeFromDisk,
  storeFile,
  sweepFiles,
  type FileKind,
  type StoredFile,
} from "@realentity/storm-files";
import { FILE_KINDS, readAppSource, type AppDefinition, type FileRef, type ServerEnv } from "@realentity/storm-shared";
import { BadRequestException, Inject, Injectable, NotFoundException, PayloadTooLargeException } from "@nestjs/common";
import { createReadStream, type ReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { SERVER_ENV } from "../config/server-env";
import { PrismaService } from "../database/prisma.service";
import { type UploadedFile } from "../documents/documents.service";
import { changingData } from "./app-lock";

/**
 * M46: the files and images of entities' fields. Uploaded on the form first (unsaved: no entity yet), then attached
 * when the form is saved: the entity keeps { id, name, mime, size }, never the bytes. Checked and stored by
 * @realentity/storm-files (by content, never by the name or the browser's word), an image with a WebP thumbnail. A
 * file replaced or cleared on the form, or whose entity or App is deleted, goes with it.
 */
@Injectable()
export class AppFilesService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SERVER_ENV) private readonly env: ServerEnv,
    private readonly integrations: Integrations,
  ) {}

  async upload(userId: string, appId: string, typeName: string, fieldName: string, file: UploadedFile | undefined): Promise<FileRef> {
    const kind = await this.fileKind(userId, appId, typeName, fieldName);
    if (!file || file.size === 0) throw new BadRequestException("No file, or an empty one");
    const { downloadMaxMb } = await this.integrations.runLimits(userId);
    if (file.size > downloadMaxMb * 1_048_576) throw new PayloadTooLargeException(`Larger than ${downloadMaxMb} MB`);
    const stored = await storeFile(this.env.DOCUMENTS_DIR, file.buffer, file.originalname, kind).catch((error: unknown) => {
      throw error instanceof FileProblem ? new BadRequestException(error.message) : error;
    });
    // The App as it is now: saved since the upload began, the field may be gone or take something else (M72-T7).
    const ref = await changingData(this.prisma, userId, appId, async () => {
      if ((await this.fileKind(userId, appId, typeName, fieldName)) !== kind) throw new BadRequestException(`${typeName}.${fieldName} has changed: upload it again`);
      const ids = await appTypes.ids(this.prisma.client, { userId }, { kind: "app", id: appId });
      return recordFile(this.prisma.client, { userId }, ids.field(typeName, fieldName), stored);
    }).catch(async (error: unknown) => {
      await removeFromDisk(this.env.DOCUMENTS_DIR, [stored]);
      throw error;
    });
    await sweepFiles(this.prisma.client, { userId }, this.env.DOCUMENTS_DIR, appId);
    return ref;
  }

  /**
   * The form's file ids swapped for their references, each checked to be an upload to this App, type and field
   * (unsaved, or already this entity's); the uploads are then the entity's. `ids`: the App's (M74-T5b1).
   */
  attach(userId: string, ids: AppPartIds, typeName: string, key: string, values: Record<string, unknown>, fileFields: string[]): Promise<Record<string, unknown>> {
    return attachFiles(this.prisma.client, { userId }, { ids, type: typeName, key }, values, fileFields, (field) => {
      throw new BadRequestException({ message: "Some values can't be saved", errors: [{ path: field, message: "isn't a file uploaded to this field" }] });
    });
  }

  /** With a save: the entity's files its values no longer name (replaced or cleared on the form) go, from disk after it. */
  async release(userId: string, typeId: string, key: string, ...held: unknown[]): Promise<void> {
    const gone = await releaseFiles(this.prisma.client, { userId }, { typeId, key }, ...held);
    await this.prisma.afterCommit(() => removeFromDisk(this.env.DOCUMENTS_DIR, gone));
  }

  /** Every file of an entity, gone with it, from disk after it. */
  async removeEntity(userId: string, typeId: string, key: string): Promise<void> {
    const gone = await appFiles.ofItem(this.prisma.client, { userId }, { typeId, key });
    await dropRows(this.prisma.client, { userId }, gone);
    await this.prisma.afterCommit(() => removeFromDisk(this.env.DOCUMENTS_DIR, gone));
  }

  /** M72-T7e: every file of a type's entities, gone with them, from disk after it; one not attached yet is swept later. */
  async removeType(userId: string, typeId: string): Promise<void> {
    const gone = await appFiles.ofType(this.prisma.client, { userId }, { typeId });
    await dropRows(this.prisma.client, { userId }, gone);
    await this.prisma.afterCommit(() => removeFromDisk(this.env.DOCUMENTS_DIR, gone));
  }

  /** M72-T7e: whether a file row's file is on disk. */
  async onDisk(row: Pick<AppFileRow, "path">): Promise<boolean> {
    const info = await stat(insideRoot(this.env.DOCUMENTS_DIR, row.path)).catch(() => null);
    return !!info?.isFile();
  }

  /**
   * M72-T7e: a copy of an entity's file for another of its fields: its own file on disk (checked again as the field
   * takes it) and its own row, the entity's. `made` gets the copy, for removeMade if what copies it fails.
   */
  async copy(userId: string, to: { typeId: string; fieldId: string }, key: string, row: AppFileRow, kind: FileKind, made: StoredFile[]): Promise<FileRef> {
    const stored = await storeFile(this.env.DOCUMENTS_DIR, await readStored(this.env.DOCUMENTS_DIR, row.path), row.filename, kind);
    made.push(stored);
    return entityFileOf(await appFiles.record(this.prisma.client, { userId }, { ...to, key }, stored));
  }

  /** The copies of files made by what failed, gone from disk (their rows went with its transaction). */
  async removeMade(made: StoredFile[]): Promise<void> {
    await removeFromDisk(this.env.DOCUMENTS_DIR, made);
  }

  /** With an App's deletion (its rows go with it): every file of it, from disk after it. */
  async removeApp(userId: string, appId: string): Promise<void> {
    const gone = await appFiles.ofApp(this.prisma.client, { userId }, appId);
    await this.prisma.afterCommit(() => removeFromDisk(this.env.DOCUMENTS_DIR, gone));
  }

  async file(userId: string, appFileId: string, thumb: boolean): Promise<{ stream: ReadStream; mime: string; name: string; size: number; image: boolean }> {
    const row = await appFiles.tryGet(this.prisma.client, { userId }, appFileId);
    const path = thumb ? row?.thumbPath : row?.path;
    if (!row || !path) throw new NotFoundException();
    const full = insideRoot(this.env.DOCUMENTS_DIR, path);
    const info = await stat(full).catch(() => null);
    if (!info?.isFile()) throw new NotFoundException("The file is gone");
    const image = thumb || IMAGE_MIMES.includes(row.mime);
    return { stream: createReadStream(full), mime: thumb ? "image/webp" : row.mime, name: row.filename, size: info.size, image };
  }

  /** What a file field takes, as the App is now; refused when it isn't one. */
  private async fileKind(userId: string, appId: string, typeName: string, fieldName: string): Promise<"file" | "image"> {
    const definition = await this.definition(userId, appId);
    const field = Object.hasOwn(definition.types, typeName) ? definition.types[typeName].fields[fieldName] : undefined;
    if (!field || !FILE_KINDS.includes(field.type)) throw new BadRequestException(`${typeName}.${fieldName} isn't a file or an image`);
    return field.type as "file" | "image";
  }

  private async definition(userId: string, appId: string): Promise<AppDefinition> {
    const { app, version } = (await appResources.tryCurrent(this.prisma.client, { userId }, { kind: "app", id: appId })) ?? {};
    if (!app || !version) throw new NotFoundException();
    return readAppSource(version.source);
  }
}
