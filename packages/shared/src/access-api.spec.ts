import fc from "fast-check";
import {
  ACCESS_TOKEN_PATTERN,
  AccessGrantSchema,
  AccessTokenCreateSchema,
  grantAllows,
  grantsApp,
  grantsType,
  type AccessGrantRow,
  type AccessRight,
} from "./access-api";

const APP = "00000000-0000-4000-8000-00000000a001";
const OTHER_APP = "00000000-0000-4000-8000-00000000a002";
const NOTE = "00000000-0000-4000-8000-00000000b001";
const TASK = "00000000-0000-4000-8000-00000000b002";

const grant = (over: Partial<AccessGrantRow>): AccessGrantRow => ({
  appId: APP,
  typeId: null,
  read: false,
  write: false,
  changeMine: false,
  run: false,
  ...over,
});

// M81-U1: the grant check
describe("grantAllows", () => {
  it("gives nothing without a grant", () => {
    for (const right of ["read", "write", "changeMine", "run"] as const) expect(grantAllows([], APP, NOTE, right)).toBe(false);
  });

  it("gives a type's rights only on that type, in that App", () => {
    const grants = [grant({ typeId: NOTE, read: true })];
    expect(grantAllows(grants, APP, NOTE, "read")).toBe(true);
    expect(grantAllows(grants, APP, TASK, "read")).toBe(false);
    expect(grantAllows(grants, OTHER_APP, NOTE, "read")).toBe(false);
  });

  it("gives nothing on a type from the App's own grant: a type added later is reached by no token", () => {
    // Such a row the schema refuses; one in the database anyway gives no type anything.
    const grants = [grant({ read: true, write: true, changeMine: true, run: true })];
    for (const right of ["read", "write", "changeMine"] as const) {
      expect(grantAllows(grants, APP, NOTE, right)).toBe(false);
      expect(grantAllows(grants, APP, "00000000-0000-4000-8000-00000000b0ff", right)).toBe(false);
    }
    expect(grantsType(grants, APP, NOTE)).toBe(false);
  });

  it("keeps the rights apart: read isn't write, write isn't changeMine", () => {
    expect(grantAllows([grant({ typeId: NOTE, read: true })], APP, NOTE, "write")).toBe(false);
    expect(grantAllows([grant({ typeId: NOTE, write: true })], APP, NOTE, "read")).toBe(false);
    expect(grantAllows([grant({ typeId: NOTE, write: true })], APP, NOTE, "changeMine")).toBe(false);
    expect(grantAllows([grant({ typeId: NOTE, write: true, changeMine: true })], APP, NOTE, "changeMine")).toBe(true);
  });

  it("joins the grants of two types, each on its own", () => {
    const grants = [grant({ typeId: TASK, read: true }), grant({ typeId: NOTE, write: true })];
    expect(grantAllows(grants, APP, NOTE, "write")).toBe(true);
    expect(grantAllows(grants, APP, NOTE, "read")).toBe(false);
    expect(grantAllows(grants, APP, TASK, "write")).toBe(false);
    expect(grantAllows(grants, APP, TASK, "read")).toBe(true);
  });

  it("gives run only on the App's own grant", () => {
    expect(grantAllows([grant({ run: true })], APP, null, "run")).toBe(true);
    expect(grantAllows([grant({ run: true })], OTHER_APP, null, "run")).toBe(false);
    // A run on a type's row (the database refuses it) gives nothing.
    expect(grantAllows([grant({ typeId: NOTE, run: true })], APP, null, "run")).toBe(false);
    expect(grantAllows([grant({ read: true, write: true })], APP, null, "run")).toBe(false);
  });

  it("asks a type for read, write and changeMine: none on no type", () => {
    expect(grantAllows([grant({ read: true }), grant({ typeId: NOTE, read: true })], APP, null, "read")).toBe(false);
  });

  it("is never more than one grant gives (generated)", () => {
    const ids = fc.constantFrom(APP, OTHER_APP);
    const types = fc.constantFrom(NOTE, TASK, null);
    const row = fc.record({ appId: ids, typeId: types, read: fc.boolean(), write: fc.boolean(), changeMine: fc.boolean(), run: fc.boolean() });
    const rights = fc.constantFrom<AccessRight>("read", "write", "changeMine", "run");
    fc.assert(
      fc.property(fc.array(row, { maxLength: 6 }), ids, types, rights, (grants, appId, typeId, right) => {
        const allowed = grantAllows(grants, appId, typeId, right);
        const one = grants.some((g) => grantAllows([g], appId, typeId, right));
        expect(allowed).toBe(one);
        if (allowed) expect(grantsApp(grants, appId)).toBe(true);
        if (allowed && right !== "run" && typeId) expect(grantsType(grants, appId, typeId)).toBe(true);
      }),
    );
  });
});

describe("grantsApp and grantsType", () => {
  it("name an App or a type only with some right on it", () => {
    expect(grantsApp([grant({})], APP)).toBe(false);
    expect(grantsApp([grant({ run: true })], APP)).toBe(true);
    expect(grantsType([grant({ run: true })], APP, NOTE)).toBe(false);
    expect(grantsType([grant({ typeId: NOTE, read: true })], APP, TASK)).toBe(false);
  });
});

describe("grantsApp with one right", () => {
  it("names the App for any one right alone", () => {
    for (const one of [{ read: true }, { write: true }, { write: true, changeMine: true }, { run: true }, { changeMine: true }])
      expect([one, grantsApp([grant(one)], APP)]).toEqual([one, true]);
  });
});

describe("the request schemas, what they take", () => {
  it("takes each valid grant, its missing rights false", () => {
    expect(AccessGrantSchema.parse({ appId: APP, typeId: NOTE, read: true })).toEqual({ appId: APP, typeId: NOTE, read: true, write: false, changeMine: false, run: false });
    for (const valid of [
      { typeId: NOTE, read: true },
      { typeId: NOTE, write: true },
      { typeId: NOTE, write: true, changeMine: true },
      { typeId: null, run: true },
    ])
      expect([valid, AccessGrantSchema.safeParse({ appId: APP, ...valid }).success]).toEqual([valid, true]);
  });

  it("takes an expiry with a zone offset or Z", () => {
    for (const expiresAt of ["2030-01-01T00:00:00Z", "2030-01-01T00:00:00+02:00", null])
      expect(AccessTokenCreateSchema.safeParse({ name: "Script", code: "123456", grants: [], expiresAt }).success).toBe(true);
    expect(AccessTokenCreateSchema.safeParse({ name: "Script", code: "123456", grants: [], expiresAt: "tomorrow" }).success).toBe(false);
  });
});

describe("the request schemas", () => {
  it("refuse changeMine without write, run on a type, a type's rights on no type, and a grant with no right", () => {
    expect(AccessGrantSchema.safeParse({ appId: APP, typeId: NOTE, changeMine: true }).success).toBe(false);
    for (const right of ["read", "write", "changeMine"])
      expect(AccessGrantSchema.safeParse({ appId: APP, typeId: null, write: right === "changeMine", [right]: true, run: true }).success).toBe(false);
    expect(AccessGrantSchema.safeParse({ appId: APP, typeId: NOTE, run: true }).success).toBe(false);
    expect(AccessGrantSchema.safeParse({ appId: APP, typeId: null }).success).toBe(false);
    expect(AccessGrantSchema.safeParse({ appId: APP, typeId: null, read: true, admin: true }).success).toBe(false);
  });

  it("refuse two grants on the same App and type", () => {
    const body = { name: "Script", code: "123456", grants: [grant({ typeId: NOTE, read: true }), grant({ typeId: NOTE, write: true })] };
    expect(AccessTokenCreateSchema.safeParse(body).success).toBe(false);
  });

  it("take a token only in its one shape", () => {
    expect(ACCESS_TOKEN_PATTERN.test(`storm_${"a".repeat(43)}`)).toBe(true);
    for (const bad of [`storm_${"a".repeat(42)}`, `storm_${"a".repeat(44)}`, `Storm_${"a".repeat(43)}`, `storm_${"a".repeat(42)}=`, ` storm_${"a".repeat(43)}`])
      expect(ACCESS_TOKEN_PATTERN.test(bad)).toBe(false);
  });
});
