import { type DocumentView } from "@realentity/storm-shared";
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  StreamableFile,
  UploadedFile as Uploaded,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { CurrentUser, type AuthenticatedUser } from "../auth/public.decorator";
import { DocumentsService, type UploadedFile } from "./documents.service";

/** Above the download limit's maximum (Settings → Runs & browser); the service checks the one set. */
const MAX_UPLOAD = 500 * 1_048_576;

@Controller("documents")
export class DocumentsController {
  constructor(private readonly documents: DocumentsService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser): Promise<DocumentView[]> {
    return this.documents.list(user.userId);
  }

  /**
   * multipart/form-data: `file`, and (M74-T6b2) `title` and `acronym`: a new file for the user's document of that
   * acronym, else a new document (its title needed).
   */
  @Post()
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: MAX_UPLOAD, files: 1 } }))
  upload(
    @CurrentUser() user: AuthenticatedUser,
    @Body("title") title: unknown,
    @Body("acronym") acronym: unknown,
    @Uploaded() file: UploadedFile | undefined,
  ): Promise<DocumentView> {
    const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    return this.documents.upload(user.userId, { title: text(title), acronym: text(acronym) }, file);
  }

  /** M74-T6b2: its current file is no longer offered; the document keeps its acronym. */
  @Delete(":acronym")
  @HttpCode(204)
  remove(@CurrentUser() user: AuthenticatedUser, @Param("acronym") acronym: string): Promise<void> {
    return this.documents.remove(user.userId, acronym);
  }

  /** Any file of the user's documents (M74-T6b2), always a download: a document is not to open in this origin. */
  @Get("files/:documentFileId")
  @Header("Content-Security-Policy", "sandbox")
  @Header("X-Content-Type-Options", "nosniff")
  async file(@CurrentUser() user: AuthenticatedUser, @Param("documentFileId", ParseUUIDPipe) documentFileId: string): Promise<StreamableFile> {
    const file = await this.documents.file(user.userId, documentFileId);
    return new StreamableFile(file.stream, {
      type: file.mime,
      length: file.size,
      disposition: `attachment; filename="${file.name.replace(/[^\w.-]/g, "_")}"`,
    });
  }
}
