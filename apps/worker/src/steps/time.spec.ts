import * as fc from "fast-check";
import { dateIn, durationMs, hasOffset, toInstant } from "./time";

describe("times for the calendar and flow.later (M14)", () => {
  it("reads a wall-clock time in its zone, summer and winter", () => {
    expect(toInstant("2026-11-12T10:00", "Europe/Sofia").toISOString()).toBe("2026-11-12T08:00:00.000Z");
    expect(toInstant("2026-07-01T10:00:00", "Europe/Sofia").toISOString()).toBe("2026-07-01T07:00:00.000Z");
    expect(toInstant("2026-11-12T10:00", "America/New_York").toISOString()).toBe("2026-11-12T15:00:00.000Z");
  });

  it("around a change of offset: the zone's offset after the change", () => {
    // Sofia moves to summer time at 03:00 on 29 March 2026; 04:00 is already +03:00.
    expect(toInstant("2026-03-29T04:00", "Europe/Sofia").toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(toInstant("2026-10-25T12:00", "Europe/Sofia").toISOString()).toBe("2026-10-25T10:00:00.000Z");
  });

  // M73-T4: as calendars and Temporal read them, east and west of UTC alike
  it("a time the clocks skip moves forward by the gap", () => {
    // Sofia: 03:00 becomes 04:00 on 29 March 2026; 03:30 is read as 04:30 (+03:00).
    expect(toInstant("2026-03-29T03:30", "Europe/Sofia").toISOString()).toBe("2026-03-29T01:30:00.000Z");
    expect(toInstant("2026-03-29T03:00", "Europe/Sofia").toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(toInstant("2026-03-29T02:59", "Europe/Sofia").toISOString()).toBe("2026-03-29T00:59:00.000Z");
    // New York: 02:00 becomes 03:00 on 8 March 2026; 02:30 is read as 03:30 (-04:00).
    expect(toInstant("2026-03-08T02:30", "America/New_York").toISOString()).toBe("2026-03-08T07:30:00.000Z");
  });

  it("a time the clocks go through twice is the first one", () => {
    // Sofia: 04:00 becomes 03:00 on 25 October 2026; 03:30 is the first, still +03:00.
    expect(toInstant("2026-10-25T03:30", "Europe/Sofia").toISOString()).toBe("2026-10-25T00:30:00.000Z");
    expect(toInstant("2026-10-25T04:00", "Europe/Sofia").toISOString()).toBe("2026-10-25T02:00:00.000Z");
    // New York: 02:00 becomes 01:00 on 1 November 2026; 01:30 is the first, still -04:00.
    expect(toInstant("2026-11-01T01:30", "America/New_York").toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(toInstant("2026-11-01T02:30", "America/New_York").toISOString()).toBe("2026-11-01T07:30:00.000Z");
  });

  it("the date in a zone at an instant", () => {
    expect(dateIn("Europe/Sofia", new Date("2026-03-28T22:30:00Z"))).toBe("2026-03-29");
    expect(dateIn("America/New_York", new Date("2026-03-28T22:30:00Z"))).toBe("2026-03-28");
  });

  it("keeps a time that names its offset", () => {
    expect(hasOffset("2026-11-12T10:00:00+01:00")).toBe(true);
    expect(hasOffset("2026-11-12T10:00")).toBe(false);
    expect(toInstant("2026-11-12T10:00:00+01:00", "Europe/Sofia").toISOString()).toBe("2026-11-12T09:00:00.000Z");
    expect(toInstant("2026-11-12T10:00:00Z", "Europe/Sofia").toISOString()).toBe("2026-11-12T10:00:00.000Z");
  });

  it("reads delays", () => {
    expect(durationMs("7d")).toBe(7 * 86_400_000);
    expect(durationMs("36h")).toBe(36 * 3_600_000);
    expect(durationMs("30m")).toBe(30 * 60_000);
  });

  it("a day of a delay is 24 hours across a change of the clocks: 09:00 the day before is 10:00 after it (M73-T4)", () => {
    const before = toInstant("2026-03-28T09:00", "Europe/Sofia").getTime();
    expect(new Date(before + durationMs("1d")).toISOString()).toBe(toInstant("2026-03-29T10:00", "Europe/Sofia").toISOString());
  });
});

// M73-T4: for any instant from 1990 to 2100 and zones east and west of UTC, a half-hour one among them (fast-check)
describe("wall-clock times, for any instant", () => {
  const ZONES = ["Europe/Sofia", "America/New_York", "Australia/Sydney", "Asia/Kolkata", "Australia/Lord_Howe", "UTC"];
  /** The wall-clock time at an instant in a zone, as YYYY-MM-DDTHH:mm. */
  const wallOf = (at: Date, zone: string) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(at);
    const get = (type: string) => parts.find((p) => p.type === type)?.value;
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
  };
  const offsetAt = (ms: number, zone: string) => Date.parse(`${wallOf(new Date(ms), zone)}Z`) - Math.floor(ms / 60_000) * 60_000;
  /** Each zone's changes of the clocks from 2020 to 2040: the minute its offset changes, found month by month. */
  const changes = ZONES.flatMap((zone) => {
    const found: number[] = [];
    for (let year = 2020; year < 2040; year++) {
      for (let month = 0; month < 12; month++) {
        let [low, high] = [Date.UTC(year, month, 1), Date.UTC(year, month + 1, 1)];
        if (offsetAt(low, zone) === offsetAt(high, zone)) continue;
        while (high - low > 60_000) {
          const middle = Math.floor((low + high) / 120_000) * 60_000;
          if (offsetAt(middle, zone) === offsetAt(low, zone)) low = middle;
          else high = middle;
        }
        found.push(high);
      }
    }
    return found;
  });
  const anywhere = fc
    .integer({ min: Date.UTC(1990, 0, 1) / 60_000, max: Date.UTC(2100, 0, 1) / 60_000 })
    .map((minutes) => new Date(minutes * 60_000));
  // Most within three hours of a change, where the rules are put to the test.
  const nearChange = fc
    .tuple(fc.constantFrom(...changes), fc.integer({ min: -180, max: 180 }))
    .map(([change, minutes]) => new Date(change + minutes * 60_000));
  const instant = fc.oneof({ weight: 1, arbitrary: anywhere }, { weight: 3, arbitrary: nearChange });

  it("finds the zones' changes of the clocks: two a year where they change them", () => {
    expect(changes.length).toBeGreaterThan(4 * 20 * 2 - 5);
  });

  it("the wall-clock time an instant shows reads back as that time, at its first instant; its date is dateIn's", () => {
    fc.assert(
      fc.property(instant, fc.constantFrom(...ZONES), (at, zone) => {
        const wall = wallOf(at, zone);
        const read = toInstant(wall, zone);
        expect(wallOf(read, zone)).toBe(wall);
        expect(read.getTime()).toBeLessThanOrEqual(at.getTime());
        expect(dateIn(zone, at)).toBe(wall.slice(0, 10));
      }),
      { numRuns: 2000 },
    );
  });

  it("any wall-clock time is read as itself, or, when the clocks skip it, as up to an hour later", () => {
    fc.assert(
      fc.property(instant, fc.constantFrom(...ZONES), (at, zone) => {
        // Any wall-clock time: an instant's UTC fields read as a time in the zone.
        const wall = at.toISOString().slice(0, 16);
        const shown = wallOf(toInstant(wall, zone), zone);
        const ahead = Date.parse(`${shown}Z`) - Date.parse(`${wall}Z`);
        expect(ahead).toBeGreaterThanOrEqual(0);
        expect(ahead).toBeLessThanOrEqual(3_600_000);
      }),
      { numRuns: 2000 },
    );
  });
});
