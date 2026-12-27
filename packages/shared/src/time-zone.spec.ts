import { dayStartIn } from "./time-zone";

// 0.8.0: a day starts at midnight in Storm's time zone, not UTC's (History's From and To)
describe("dayStartIn", () => {
  it("is the day's midnight in the zone, and the next day's with days: 1", () => {
    expect(dayStartIn("2026-12-27", "Europe/Sofia").toISOString()).toBe("2026-12-26T22:00:00.000Z");
    expect(dayStartIn("2026-12-27", "Europe/Sofia", 1).toISOString()).toBe("2026-12-27T22:00:00.000Z");
    expect(dayStartIn("2026-12-27", "UTC").toISOString()).toBe("2026-12-27T00:00:00.000Z");
    expect(dayStartIn("2026-12-27", "America/New_York").toISOString()).toBe("2026-12-27T05:00:00.000Z");
  });

  it("on a day the clocks change, its midnight by the offset of that midnight", () => {
    // Sofia moves to summer time at 03:00 on 28 March 2027: the day starts at +2 and the next at +3.
    expect(dayStartIn("2027-03-28", "Europe/Sofia").toISOString()).toBe("2027-03-27T22:00:00.000Z");
    expect(dayStartIn("2027-03-28", "Europe/Sofia", 1).toISOString()).toBe("2027-03-28T21:00:00.000Z");
  });
});
