/**
 * The time zone every test runs in: the server's (the default for schedules, the morning brief, …) and, in the
 * browser tests, the browser's (a new schedule's default tz). The expectations are written in it, so the results are
 * the same on every machine and in CI, whatever its own zone.
 */
export const TEST_TIME_ZONE = "Europe/Sofia";

/**
 * M73-T8: the date `days` from now in the tests' zone (YYYY-MM-DD): the day Storm's `$today` and the pages count from.
 * UTC's is a day behind it before midnight here, which failed every test that made its dates so for two hours a night.
 */
export function testDay(days = 0): string {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: TEST_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
  return format.format(new Date(Date.now() + days * 86_400_000));
}
