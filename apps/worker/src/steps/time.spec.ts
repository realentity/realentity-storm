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
