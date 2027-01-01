import { accessTokens, appTypes, apps, type AccessGrantData, type AccessTokenWithGrants } from "@realentity/storm-db";
import {
  ACCESS_TOKEN_PREFIX,
  ACCESS_TOKEN_SHOWN,
  ACCESS_TOKENS_MAX,
  AccessTokenCreateSchema,
  AccessTokenUpdateSchema,
  readAppSource,
  type AccessGrantChoiceView,
  type AccessGrantView,
  type AccessLogEntryView,
  type AccessTokenMadeView,
  type AccessTokenView,
} from "@realentity/storm-shared";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { type z } from "zod";
import { AuthService } from "../auth/auth.service";
import { PrismaService } from "../database/prisma.service";

type CreateBody = z.output<typeof AccessTokenCreateSchema>;
type UpdateBody = z.output<typeof AccessTokenUpdateSchema>;

const LOG_SHOWN = 200;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * M81 (notes: public API): the access tokens of Settings → Access tokens. A token is made once and shown once: Storm
 * keeps its SHA-256 and its first characters only. Making one, and changing its grants or its expiry, asks for the
 * authenticator code again (it lets a program in); a name alone, revoking and deleting (which only take access away)
 * don't. Every grant is checked to name an App of the user's, and a type of that App.
 */
@Injectable()
export class AccessTokensService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  async list(userId: string): Promise<AccessTokenView[]> {
    return (await accessTokens.list(this.prisma.client, { userId })).map((row) => view(row));
  }

  /** What a grant can name: the user's Apps, each with its types (by id) and whether they are of mine. */
  async choices(userId: string): Promise<AccessGrantChoiceView[]> {
    const choices: AccessGrantChoiceView[] = [];
    for (const { app, version } of await apps.listCurrent(this.prisma.client, { userId })) {
      const definition = readAppSource(version.source);
      const kept = await appTypes.list(this.prisma.client, { userId }, { kind: "app", id: app.appId });
      choices.push({
        appId: app.appId,
        name: app.name,
        types: kept
          .filter((type) => Object.hasOwn(definition.types, type.acronym))
          .map((type) => ({ typeId: type.id, acronym: type.acronym, title: type.title, mine: definition.types[type.acronym].mine === true })),
      });
    }
    return choices.sort((a, b) => a.name.localeCompare(b.name));
  }

  async create(userId: string, body: CreateBody): Promise<AccessTokenMadeView> {
    this.auth.checkCode(body.code);
    if ((await accessTokens.count(this.prisma.client, { userId })) >= ACCESS_TOKENS_MAX)
      throw new ConflictException(`At most ${ACCESS_TOKENS_MAX} access tokens: delete one you no longer use first`);
    const expiresAt = future(body.expiresAt);
    const grants = await this.checked(userId, body.grants);
    const token = `${ACCESS_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const row = await accessTokens
      .create(this.prisma.client, { userId }, { name: body.name, tokenHash: sha256(token), prefix: token.slice(0, ACCESS_TOKEN_SHOWN), expiresAt, design: body.design, grants })
      .catch(nameTaken(body.name));
    return { ...view(row), token };
  }

  async update(userId: string, accessTokenId: string, body: UpdateBody): Promise<AccessTokenView> {
    const existing = await this.row(userId, accessTokenId);
    // M82: Design is a right as a grant is: a change of it asks for the code, and a revoked token gets none.
    const rights = body.grants !== undefined || body.expiresAt !== undefined || body.design !== undefined;
    if (existing.revokedAt && rights) throw new ConflictException("A revoked token stays revoked: make a new one");
    if (rights) this.auth.checkCode(body.code);
    const grants = body.grants !== undefined ? await this.checked(userId, body.grants) : undefined;
    const expiresAt = body.expiresAt !== undefined ? future(body.expiresAt) : undefined;
    const row = await this.prisma.client
      .$transaction((tx) => accessTokens.update(tx, { userId }, accessTokenId, { name: body.name, expiresAt, design: body.design, grants }))
      .catch(nameTaken(body.name ?? existing.name));
    return view(row);
  }

  async revoke(userId: string, accessTokenId: string): Promise<AccessTokenView> {
    if (!(await accessTokens.revoke(this.prisma.client, { userId }, accessTokenId))) throw new NotFoundException();
    return view(await this.row(userId, accessTokenId));
  }

  async delete(userId: string, accessTokenId: string): Promise<void> {
    const { count } = await accessTokens.delete(this.prisma.client, { userId }, accessTokenId);
    if (count !== 1) throw new NotFoundException();
  }

  async log(userId: string, accessTokenId: string): Promise<AccessLogEntryView[]> {
    await this.row(userId, accessTokenId);
    const rows = await accessTokens.log.list(this.prisma.client, { userId }, accessTokenId, LOG_SHOWN);
    return rows.map((entry) => ({ ...entry, at: entry.at.toISOString() }));
  }

  private async row(userId: string, accessTokenId: string): Promise<AccessTokenWithGrants> {
    const row = await accessTokens.tryGet(this.prisma.client, { userId }, accessTokenId);
    if (!row) throw new NotFoundException();
    return row;
  }

  /** The grants, each naming an App of the user's and, if any, a type of that App: else refused. */
  private async checked(userId: string, grants: CreateBody["grants"]): Promise<AccessGrantData[]> {
    const typesOf = new Map<string, Set<string>>();
    for (const grant of grants) {
      let types = typesOf.get(grant.appId);
      if (!types) {
        const app = await apps.tryGet(this.prisma.client, { userId }, { kind: "app", id: grant.appId }, { select: { appId: true } });
        if (!app) throw new BadRequestException(`No App ${grant.appId}`);
        types = new Set((await appTypes.list(this.prisma.client, { userId }, { kind: "app", id: grant.appId })).map((type) => type.id));
        typesOf.set(grant.appId, types);
      }
      if (grant.typeId !== null && !types.has(grant.typeId)) throw new BadRequestException(`No type ${grant.typeId} in App ${grant.appId}`);
    }
    return grants.map(({ appId, typeId, read, write, changeMine, run }) => ({ appId, typeId, read, write, changeMine, run }));
  }
}

/** An expiry to come, as a date; null, never. One in the past is refused. */
function future(expiresAt: string | null): Date | null {
  if (expiresAt === null) return null;
  const date = new Date(expiresAt);
  if (date.getTime() <= Date.now()) throw new BadRequestException("The expiry must be in the future");
  return date;
}

const nameTaken = (name: string) => (error: unknown) => {
  throw (error as { code?: string }).code === "P2002" ? new ConflictException(`You already have a token named "${name}"`) : error;
};

export function grantViews(row: AccessTokenWithGrants): AccessGrantView[] {
  return row.grants.map((grant) => ({
    appId: grant.appId,
    typeId: grant.typeId,
    read: grant.read,
    write: grant.write,
    changeMine: grant.changeMine,
    run: grant.run,
    appName: grant.app.name,
    typeTitle: grant.type?.title ?? null,
  }));
}

function view(row: AccessTokenWithGrants): AccessTokenView {
  const status = row.revokedAt ? "revoked" : row.expiresAt && row.expiresAt.getTime() <= Date.now() ? "expired" : "active";
  return {
    accessTokenId: row.accessTokenId,
    name: row.name,
    prefix: row.prefix,
    status,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    design: row.design,
    dateCreated: row.dateCreated.toISOString(),
    grants: grantViews(row),
  };
}
