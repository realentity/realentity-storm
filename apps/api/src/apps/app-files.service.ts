import { Integrations } from "@realentity/storm-db";
import { attachFiles, dropRows, FileProblem, IMAGE_MIMES, insideRoot, recordFile, releaseFiles, removeFromDisk, storeFile, sweepFiles } from "@realentity/storm-files";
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
      return recordFile(this.prisma.client, appId, typeName, fieldName, stored);
    }).catch(async (error: unknown) => {
      await removeFromDisk(this.env.DOCUMENTS_DIR, [stored]);
      throw error;
    });
    await sweepFiles(this.prisma.client, this.env.DOCUMENTS_DIR, appId);
    return ref;
  }

  /**
   * The form's file ids swapped for their references, each checked to be an upload to this App, type and field
   * (unsaved, or already this entity's); the uploads are then the entity's.
   */
  attach(appId: string, typeName: string, key: string, values: Record<string, unknown>, fileFields: string[]): Promise<Record<string, unknown>> {
    return attachFiles(this.prisma.client, { appId, type: typeName, key }, values, fileFields, (field) => {
      throw new BadRequestException({ message: "Some values can't be saved", errors: [{ path: field, message: "isn't a file uploaded to this field" }] });
    });
  }

  /** With a save: the entity's files its values no longer name (replaced or cleared on the form) go, from disk after it. */
  async release(appId: string, typeName: string, key: string, ...held: unknown[]): Promise<void> {
    const gone = await releaseFiles(this.prisma.client, { appId, type: typeName, key }, ...held);
    await this.prisma.afterCommit(() => removeFromDisk(this.env.DOCUMENTS_DIR, gone));
  }

  /** Every file of an entity, gone with it, from disk after it. */
  async removeEntity(appId: string, typeName: string, key: string): Promise<void> {
    const gone = await this.prisma.client.appFile.findMany({ where: { appId, type: typeName, key } });
    await dropRows(this.prisma.client, gone);
    await this.prisma.afterCommit(() => removeFromDisk(this.env.DOCUMENTS_DIR, gone));
  }

  /** With an App's deletion (its rows go with it): every file of it, from disk after it. */
  async removeApp(appId: string): Promise<void> {
    const gone = await this.prisma.client.appFile.findMany({ where: { appId }, select: { path: true, thumbPath: true } });
    await this.prisma.afterCommit(() => removeFromDisk(this.env.DOCUMENTS_DIR, gone));
  }

  /** With a save that deletes them: every file of a type, or of one field of it, from disk after it. */
  async remove(appId: string, { type, field = null }: { type: string; field?: string | null }): Promise<void> {
    // Only where they are: they may be many.
    const gone = await this.prisma.client.$queryRaw<{ path: string; thumbPath: string | null }[]>`
      DELETE FROM "AppFiles" WHERE "appId" = ${appId}::uuid AND "type" = ${type} AND (${field}::text IS NULL OR "field" = ${field}::text)
      RETURNING "path", "thumbPath"`;
    if (gone.length > 0) await this.prisma.afterCommit(() => removeFromDisk(this.env.DOCUMENTS_DIR, gone));
  }

  async file(userId: string, appFileId: string, thumb: boolean): Promise<{ stream: ReadStream; mime: string; name: string; size: number; image: boolean }> {
    const row = await this.prisma.client.appFile.findFirst({ where: { appFileId, app: { userId } } });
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
    const app = await this.prisma.client.app.findFirst({ where: { appId, userId } });
    const version = app?.currentVersionId ? await this.prisma.client.appVersion.findUnique({ where: { appVersionId: app.currentVersionId } }) : null;
    if (!app || !version) throw new NotFoundException();
    return readAppSource(version.source);
  }
}
