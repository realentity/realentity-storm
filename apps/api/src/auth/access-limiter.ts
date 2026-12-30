/** M81: the gate's limits; the tests give their own. */
export interface AccessLimits {
  /** Refused attempts with a token from one address within `failureWindowMs` before it is blocked… */
  failuresPerAddress: number;
  failureWindowMs: number;
  /** …for this long (every call from it refused, with a good token too). */
  blockMs: number;
  /** Calls (an MCP batch: each of its messages) one token makes in a minute before it waits. */
  callsPerTokenPerMinute: number;
  /** How long the access log and the refusals are kept. */
  logDays: number;
}

/** At most this many addresses and tokens are counted at once: past it, the oldest go (memory stays bounded). */
export const COUNTED_MAX = 10_000;
/** A block is told on Telegram at most once in this time, whichever addresses: alerts can't be flooded. */
export const ALERT_EVERY_MS = 60 * 60_000;
const MINUTE = 60_000;

/** What a refused attempt did: nothing yet, blocked its address now, and whether to tell it. */
export interface FailureOutcome {
  blocked: boolean;
  /** Told on Telegram now: the addresses blocked since the last time it was. */
  tell: { addresses: number } | null;
}

/**
 * M81 (notes: public API, "The guard"): the token gate's counting, apart from HTTP and the database, with the time
 * given: refused attempts per address (blocked for a while after too many), calls per token per minute, and the
 * alerts. Every map is bounded: entries are dropped once they no longer count, and the oldest go past COUNTED_MAX.
 */
export class AccessLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly blockedUntil = new Map<string, number>();
  private readonly calls = new Map<string, number[]>();
  private toldAt = -Infinity;
  private blockedSinceTold = 0;

  constructor(private readonly limits: AccessLimits) {}

  /** Whether calls from the address are refused now. */
  blocked(address: string, now: number): boolean {
    const until = this.blockedUntil.get(address);
    if (until === undefined) return false;
    if (until > now) return true;
    this.blockedUntil.delete(address);
    return false;
  }

  /** A refused attempt with a token from the address. */
  failed(address: string, now: number): FailureOutcome {
    const recent = within(this.failures.get(address), now, this.limits.failureWindowMs);
    recent.push(now);
    if (recent.length < this.limits.failuresPerAddress) {
      bounded(this.failures, address).set(address, recent);
      return { blocked: false, tell: null };
    }
    this.failures.delete(address);
    bounded(this.blockedUntil, address).set(address, now + this.limits.blockMs);
    this.blockedSinceTold++;
    if (now - this.toldAt < ALERT_EVERY_MS) return { blocked: true, tell: null };
    this.toldAt = now;
    const tell = { addresses: this.blockedSinceTold };
    this.blockedSinceTold = 0;
    return { blocked: true, tell };
  }

  /** Whether the token may make `count` more calls this minute; if it may, they are counted. */
  charge(accessTokenId: string, now: number, count = 1): boolean {
    const recent = within(this.calls.get(accessTokenId), now, MINUTE);
    if (recent.length + count > this.limits.callsPerTokenPerMinute) {
      bounded(this.calls, accessTokenId).set(accessTokenId, recent);
      return false;
    }
    for (let i = 0; i < count; i++) recent.push(now);
    bounded(this.calls, accessTokenId).set(accessTokenId, recent);
    return true;
  }

  /** Drops what no longer counts (run now and then, so idle entries go too). */
  sweep(now: number): void {
    for (const [address, at] of this.failures) if (within(at, now, this.limits.failureWindowMs).length === 0) this.failures.delete(address);
    for (const [address, until] of this.blockedUntil) if (until <= now) this.blockedUntil.delete(address);
    for (const [token, at] of this.calls) if (within(at, now, MINUTE).length === 0) this.calls.delete(token);
  }

  /** How many entries are kept (for the tests). */
  size(): number {
    return this.failures.size + this.blockedUntil.size + this.calls.size;
  }
}

/** The times still within the window before now. */
function within(times: number[] | undefined, now: number, windowMs: number): number[] {
  return (times ?? []).filter((at) => now - at < windowMs);
}

/** The map, its oldest entry dropped first when it is full and key would be a new one. */
function bounded<V>(map: Map<string, V>, key: string): Map<string, V> {
  if (!map.has(key) && map.size >= COUNTED_MAX) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  return map;
}
