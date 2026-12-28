/**
 * The time zone every test runs in: the server's (the default for schedules, the morning brief, …) and, in the
 * browser tests, the browser's (a new schedule's default tz). The expectations are written in it, so the results are
 * the same on every machine and in CI, whatever its own zone.
 */
export const TEST_TIME_ZONE = "Europe/Sofia";

/**
 * M73-T8: the date `days` from now in the tests' zone (YYYY-MM-DD): the day Storm's `$today` and the pages count from.
 * UTC's is a day behind it before midnight here, which failed every test that made its dates so for two hours a night.
 * M79-T5: today's date there, then `days` calendar days on: `days` × 24 hours across the clocks changing landed a day
 * off in the hour before midnight (23:26 on 2026-12-28 + 90 × 24 h is 2027-03-29 00:26 there, the clocks gone forward).
 */
export function testDay(days = 0, now = Date.now()): string {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: TEST_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
  const [year, month, day] = format.format(new Date(now)).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}
