import { defaultCatalog } from "@realentity/storm-steps";
import { MapStep } from "./map-alert-steps";

const FORECAST = { hourly: { time: ["2026-11-03T14:00", "2026-11-03T15:00", "2026-11-03T16:00"], temperature_2m: [12.1, 9.4, 9.8] } };

const map = (from: unknown, expression: string, maxItems?: number) =>
  new MapStep().execute(defaultCatalog().get("data.map")!.input.parse({ from, expression, maxItems })) as Promise<{ items: unknown[]; value: unknown }>;

// M29-U2
describe("data.map", () => {
  it("parallel arrays into one item each; one summary object into one item", async () => {
    expect((await map(FORECAST, '$map(hourly.time, function($t, $i) { { "time": $t, "temp": hourly.temperature_2m[$i] } })')).items).toEqual([
      { time: "2026-11-03T14:00", temp: 12.1 },
      { time: "2026-11-03T15:00", temp: 9.4 },
      { time: "2026-11-03T16:00", temp: 9.8 },
    ]);
    const lowest = await map(
      FORECAST,
      `(
        $t := hourly.temperature_2m;
        $low := $min($t);
        $at := $map($t, function($v, $i) { $v = $low ? $i })[0];
        { "place": "Sofia", "min": $low, "at": $substringAfter(hourly.time[$at], "T") }
      )`,
    );
    expect(lowest).toEqual({ items: [{ place: "Sofia", min: 9.4, at: "15:00" }], value: { place: "Sofia", min: 9.4, at: "15:00" } });
  });

  it("anything else as { value }; nothing matched, no items; at most maxItems", async () => {
    expect((await map(FORECAST, "hourly.temperature_2m")).items).toEqual([{ value: 12.1 }, { value: 9.4 }, { value: 9.8 }]);
    expect(await map(FORECAST, "daily.sunrise")).toEqual({ items: [], value: null });
    expect((await map(FORECAST, "hourly.time", 2)).items).toHaveLength(2);
  });

  it("stops an expression that doesn't end, and says what is wrong with one that fails", async () => {
    await expect(map({}, "($f := function($n) { $f($n + 1) }; $f(0))")).rejects.toThrow(/^data\.map: .*(timeout|stack)/i);
    await expect(map(FORECAST, '$number("x")')).rejects.toThrow(/^data\.map: /);
  });

  // M73-T4
  it("$today is the date in Storm's zone, not UTC's: just after midnight there it is already the next day", async () => {
    // 23:30 UTC on 21 December is 08:30 on the 22nd in Tokyo, 01:30 on the 22nd in Sofia, 18:30 on the 21st in New York.
    const at = new Date("2026-12-21T23:30:00Z");
    const today = (zone: string) =>
      new MapStep(() => zone, () => at).execute(defaultCatalog().get("data.map")!.input.parse({ from: {}, expression: "$today" })) as Promise<{ value: unknown }>;
    expect((await today("Asia/Tokyo")).value).toBe("2026-12-22");
    expect((await today("Europe/Sofia")).value).toBe("2026-12-22");
    expect((await today("America/New_York")).value).toBe("2026-12-21");
    expect((await today("UTC")).value).toBe("2026-12-21");
  });

  it("$time is the time of day in Storm's zone, and $now() the step's moment, with its picture and zone too", async () => {
    const at = new Date("2026-12-21T23:30:00Z");
    const value = async (zone: string, expression: string) =>
      ((await new MapStep(() => zone, () => at).execute(defaultCatalog().get("data.map")!.input.parse({ from: {}, expression }))) as { value: unknown }).value;
    expect(await value("Europe/Sofia", "$time")).toBe("01:30");
    expect(await value("America/New_York", "$time")).toBe("18:30");
    expect(await value("Europe/Sofia", '$today & "T" & $time')).toBe("2026-12-22T01:30");
    expect(await value("Europe/Sofia", "$now()")).toBe("2026-12-21T23:30:00.000Z");
    expect(await value("Europe/Sofia", '$now("[H01]:[m01]", "+0900")')).toBe("08:30");
  });
});
