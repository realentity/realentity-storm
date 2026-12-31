import { ALERT_EVERY_MS, AccessLimiter, COUNTED_MAX, type AccessLimits } from "./access-limiter";
import { addressOf, bearerOf, hasBearer, LAST_USED_RESOLUTION_MS, usable, usedLongAgo } from "./token-gate.service";

const LIMITS: AccessLimits = { failuresPerAddress: 3, failureWindowMs: 1000, blockMs: 500, callsPerTokenPerMinute: 2, logDays: 30 };
const TOKEN = `storm_${"a".repeat(43)}`;

// M81-T7: the token gate's counting, by the millisecond
describe("AccessLimiter", () => {
  it("blocks an address at its third refusal in the window, until the block's end and not a moment longer", () => {
    const limiter = new AccessLimiter(LIMITS);
    expect(limiter.failed("a", 0)).toEqual({ blocked: false, tell: null });
    expect(limiter.failed("a", 10).blocked).toBe(false);
    expect(limiter.blocked("a", 10)).toBe(false);
    expect(limiter.failed("a", 20)).toEqual({ blocked: true, tell: { addresses: 1 } });
    expect(limiter.blocked("a", 20)).toBe(true);
    expect(limiter.blocked("a", 519)).toBe(true);
    expect(limiter.blocked("a", 520)).toBe(false);
    // Another address isn't blocked by it.
    expect(limiter.blocked("b", 20)).toBe(false);
  });

  it("counts a refusal only within the window: one exactly a window old no longer does", () => {
    const limiter = new AccessLimiter(LIMITS);
    limiter.failed("a", 0);
    limiter.failed("a", 500);
    expect(limiter.failed("a", 1000).blocked).toBe(false); // the one at 0 is out: 500, 1000
    expect(limiter.failed("a", 1001).blocked).toBe(true); // 500, 1000, 1001
  });

  it("tells a block once an hour at most, with how many addresses since", () => {
    const limiter = new AccessLimiter({ ...LIMITS, failuresPerAddress: 1 });
    expect(limiter.failed("a", 0).tell).toEqual({ addresses: 1 });
    // Blocked all the same: only the alert waits.
    expect(limiter.failed("b", 1)).toEqual({ blocked: true, tell: null });
    expect(limiter.failed("c", ALERT_EVERY_MS - 1).tell).toBeNull();
    expect(limiter.failed("d", ALERT_EVERY_MS).tell).toEqual({ addresses: 3 });
  });

  it("limits a token's calls per minute, a batch's messages each", () => {
    const limiter = new AccessLimiter(LIMITS);
    expect(limiter.charge("t", 0)).toBe(true);
    expect(limiter.charge("t", 1)).toBe(true);
    expect(limiter.charge("t", 2)).toBe(false);
    expect(limiter.charge("u", 2)).toBe(true);
    // Exactly a minute after the first, it no longer counts.
    expect(limiter.charge("t", 59_999)).toBe(false);
    expect(limiter.charge("t", 60_000)).toBe(true);
    expect(new AccessLimiter(LIMITS).charge("v", 0, 3)).toBe(false);
    expect(new AccessLimiter(LIMITS).charge("v", 0, 2)).toBe(true);
  });

  it("keeps nothing that no longer counts, and never more than its bound", () => {
    const limiter = new AccessLimiter({ ...LIMITS, failuresPerAddress: 100 });
    limiter.failed("a", 0);
    limiter.charge("t", 0);
    limiter.sweep(999);
    expect(limiter.size()).toBe(2);
    limiter.sweep(60_000);
    expect(limiter.size()).toBe(0);

    for (let i = 0; i < COUNTED_MAX + 50; i++) limiter.failed(`addr-${i}`, 1);
    expect(limiter.size()).toBe(COUNTED_MAX);
    // The newest stay; the oldest went.
    expect(limiter.failed(`addr-${COUNTED_MAX + 49}`, 2).blocked).toBe(false);

    const blocker = new AccessLimiter({ ...LIMITS, failuresPerAddress: 1 });
    blocker.failed("x", 0);
    blocker.sweep(499);
    expect(blocker.blocked("x", 499)).toBe(true);
    blocker.sweep(500);
    expect(blocker.size()).toBe(0);
  });
});

describe("the gate's checks", () => {
  it("takes a token while it is neither revoked nor expired: its expiry is the first moment it isn't", () => {
    expect(usable({ revokedAt: null, expiresAt: null }, 0)).toBe(true);
    expect(usable({ revokedAt: new Date(0), expiresAt: null }, 0)).toBe(false);
    expect(usable({ revokedAt: null, expiresAt: new Date(1000) }, 999)).toBe(true);
    expect(usable({ revokedAt: null, expiresAt: new Date(1000) }, 1000)).toBe(false);
  });

  it("writes lastUsedAt once a minute at most", () => {
    expect(usedLongAgo(null, 0)).toBe(true);
    expect(usedLongAgo(new Date(0), LAST_USED_RESOLUTION_MS)).toBe(false);
    expect(usedLongAgo(new Date(0), LAST_USED_RESOLUTION_MS + 1)).toBe(true);
  });

  it("reads a token only from exactly Bearer and the token", () => {
    expect(bearerOf(`Bearer ${TOKEN}`)).toBe(TOKEN);
    for (const header of [undefined, "", "Bearer", `bearer ${TOKEN}`, `Bearer  ${TOKEN}`, `Bearer ${TOKEN} x`, `Bearer ${TOKEN.slice(1)}`, `Basic ${TOKEN}`, TOKEN])
      expect([header, bearerOf(header)]).toEqual([header, null]);
  });

  it("knows any bearer token, however written (a session route refuses it)", () => {
    for (const header of ["Bearer x", "bearer x", "  BEARER x", "Bearer"]) expect([header, hasBearer(header)]).toEqual([header, true]);
    for (const header of [undefined, "Basic x", "Bearerx", "x Bearer"]) expect([header, hasBearer(header)]).toEqual([header, false]);
  });

  it("takes the caller's address, at most 64 characters; none when there is none", () => {
    expect(addressOf({ ip: "203.0.113.7" })).toBe("203.0.113.7");
    expect(addressOf({ ip: "x".repeat(80) })).toBe("x".repeat(64));
    expect(addressOf({ ip: "" })).toBeNull();
    expect(addressOf({})).toBeNull();
  });
});
