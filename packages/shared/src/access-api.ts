import { z } from "zod";

/**
 * M81 (notes: public API): access tokens. A program, a script or an MCP client is let in to `/api/v1` and `/api/mcp`
 * with one, and reaches only what its grants name: per App and type, with read, write and changeMine (fields of mine)
 * as separate rights, and run (its pipelines) per App. No grant covers a type it doesn't name: a type the App gets
 * later is reached by no token until one is granted it.
 */

/** A token: `storm_` and 32 random bytes, base64url (43 characters). Anything else is refused before any lookup. */
export const ACCESS_TOKEN_PATTERN = /^storm_[A-Za-z0-9_-]{43}$/;
export const ACCESS_TOKEN_PREFIX = "storm_";
/** How much of a token is kept and shown, to tell tokens apart: `storm_` and four characters. */
export const ACCESS_TOKEN_SHOWN = ACCESS_TOKEN_PREFIX.length + 4;
/** At most this many tokens per user, and grants per token. */
export const ACCESS_TOKENS_MAX = 50;
export const ACCESS_GRANTS_MAX = 200;

export type AccessRight = "read" | "write" | "changeMine" | "run";

/** A grant as a token holds it: an App and one type of it, and its rights; or the App itself (null), and run. */
export interface AccessGrantRow {
  appId: string;
  typeId: string | null;
  read: boolean;
  write: boolean;
  changeMine: boolean;
  run: boolean;
}

/**
 * Whether the grants allow a right. Read, write and changeMine are on a type: only a grant on that type gives it. Run
 * is on the App: only the App's own grant (typeId null) gives it (`typeId` is ignored). Nothing else gives anything:
 * no grant, no right.
 */
export function grantAllows(grants: readonly AccessGrantRow[], appId: string, typeId: string | null, right: AccessRight): boolean {
  if (right === "run") return grants.some((grant) => grant.appId === appId && grant.typeId === null && grant.run);
  if (typeId === null) return false;
  return grants.some((grant) => grant.appId === appId && grant.typeId === typeId && grant[right]);
}

/** Whether the grants name the App at all (any right on it): only then is it listed, else it is as if it weren't there. */
export function grantsApp(grants: readonly AccessGrantRow[], appId: string): boolean {
  return grants.some((grant) => grant.appId === appId && (grant.read || grant.write || grant.changeMine || grant.run));
}

/** Whether the grants give any right on the type (so it is listed among the App's types). */
export function grantsType(grants: readonly AccessGrantRow[], appId: string, typeId: string): boolean {
  return (["read", "write", "changeMine"] as const).some((right) => grantAllows(grants, appId, typeId, right));
}

const Code = z.string().regex(/^\d{6}$/, "the 6-digit code from your authenticator app");

export const AccessGrantSchema = z
  .object({
    appId: z.uuid(),
    /** One type of the App; null: the App itself, which holds only run. */
    typeId: z.uuid().nullable(),
    read: z.boolean().default(false),
    write: z.boolean().default(false),
    changeMine: z.boolean().default(false),
    run: z.boolean().default(false),
  })
  .strict()
  .refine((grant) => !grant.changeMine || grant.write, { message: "changeMine needs write too", path: ["changeMine"] })
  .refine((grant) => !grant.run || grant.typeId === null, { message: "run is on the App: give it with typeId null", path: ["run"] })
  .refine((grant) => grant.typeId !== null || !(grant.read || grant.write || grant.changeMine), {
    message: "read, write and changeMine are on a type: name it (typeId); a grant covers no type it doesn't name",
    path: ["typeId"],
  })
  .refine((grant) => grant.read || grant.write || grant.changeMine || grant.run, { message: "a grant with no right", path: ["read"] });
export type AccessGrantRequest = z.infer<typeof AccessGrantSchema>;

const Grants = z
  .array(AccessGrantSchema)
  .max(ACCESS_GRANTS_MAX)
  .refine((grants) => new Set(grants.map((grant) => `${grant.appId}/${grant.typeId ?? "*"}`)).size === grants.length, {
    message: "one grant per App and type",
  });

const Name = z.string().trim().min(1).max(100);
/** When it stops working: a time to come; null, never. */
const Expires = z.iso.datetime({ offset: true }).nullable();

/**
 * M82: the Design right: Storm's steps, formats, rules and examples, and checking an App file as Import does, for an AI
 * client designing Apps with the user. Of the user's it shows only names and counts (through the check), never a value.
 */
const Design = z.boolean();

/** A new token: its name, its expiry, Design, its grants; the authenticator code (it lets a program in). */
export const AccessTokenCreateSchema = z
  .object({ name: Name, expiresAt: Expires.default(null), design: Design.default(false), grants: Grants, code: Code })
  .strict();
export type AccessTokenCreateRequest = z.input<typeof AccessTokenCreateSchema>;

/** A change: only what it names. Grants, Design or an expiry ask for the code again; a name alone doesn't. */
export const AccessTokenUpdateSchema = z
  .object({ name: Name.optional(), expiresAt: Expires.optional(), design: Design.optional(), grants: Grants.optional(), code: Code.optional() })
  .strict();
export type AccessTokenUpdateRequest = z.input<typeof AccessTokenUpdateSchema>;

/** What a grant can name (Settings → Access tokens): an App and its types. */
export interface AccessGrantChoiceView {
  appId: string;
  name: string;
  types: { typeId: string; acronym: string; title: string; mine: boolean }[];
}

export interface AccessGrantView extends AccessGrantRow {
  appName: string;
  /** The type's title; null: the App's own grant (run). */
  typeTitle: string | null;
}

export interface AccessTokenView {
  accessTokenId: string;
  name: string;
  /** `storm_` and four characters: which token it is. */
  prefix: string;
  status: "active" | "expired" | "revoked";
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  dateCreated: string;
  /** M82: Storm's steps, formats and the App file check. */
  design: boolean;
  grants: AccessGrantView[];
}

/** A token just made: the only time its value is shown. */
export interface AccessTokenMadeView extends AccessTokenView {
  token: string;
}

export interface AccessLogEntryView {
  at: string;
  method: string;
  /** The route's pattern (`/api/v1/apps/:app/...`), never the values in it. */
  route: string;
  status: number;
  address: string | null;
}

/** What `GET /api/v1/token` says of the token it is called with: never its value. */
export interface AccessTokenSelfView {
  name: string;
  prefix: string;
  expiresAt: string | null;
  /** M82: whether it may use Storm's steps, formats and the App file check. */
  design: boolean;
  grants: AccessGrantView[];
}
