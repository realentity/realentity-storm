import { describe, expect, it } from "vitest";
import { niceTicks, tickLabel } from "./chart-ticks";

// M73-T5: a chart's axis on round numbers
describe("niceTicks", () => {
  it("a count of at most 2: whole ticks, no decimals", () => {
    const axis = niceTicks(0, 2.2);
    expect(axis.ticks).toEqual([0, 1, 2, 3]);
    expect(axis.ticks.map((t) => tickLabel(t, axis.decimals))).toEqual(["0", "1", "2", "3"]);
  });

  // M73-T6: a count the same every week was 0.95, 1.00, 1.05.
  it("whole values, however flat: whole ticks around them", () => {
    const axis = niceTicks(0.95, 1.05, true);
    expect(axis.ticks).toEqual([0, 1, 2]);
    expect(axis.ticks.map((t) => tickLabel(t, axis.decimals))).toEqual(["0", "1", "2"]);
    expect(niceTicks(0.95, 1.05).decimals).toBe(2);
  });

  it("a price around 12: steps of 0.2, one decimal", () => {
    const axis = niceTicks(12.25, 12.75);
    expect(axis.ticks).toEqual([12.2, 12.4, 12.6, 12.8]);
    expect(tickLabel(axis.ticks[1], axis.decimals)).toBe("12.4");
  });

  it("thousands: round steps, short labels past ten thousand", () => {
    const axis = niceTicks(3_900, 21_000);
    expect(axis.ticks).toEqual([0, 10_000, 20_000, 30_000]);
    expect(axis.ticks.map((t) => tickLabel(t, axis.decimals))).toEqual(["0", "10.0k", "20.0k", "30.0k"]);
  });

  it("covers the values, the first and last ticks the axis's ends", () => {
    for (const [low, high] of [
      [0, 1],
      [0.003, 0.009],
      [45, 1_234],
      [7, 7],
    ] as const) {
      const axis = niceTicks(low, high);
      expect(axis.low).toBeLessThanOrEqual(low);
      expect(axis.high).toBeGreaterThanOrEqual(high);
      expect(axis.ticks.length).toBeGreaterThanOrEqual(2);
      expect(axis.ticks.length).toBeLessThanOrEqual(6);
      expect([axis.ticks[0], axis.ticks.at(-1)]).toEqual([axis.low, axis.high]);
    }
  });
});
