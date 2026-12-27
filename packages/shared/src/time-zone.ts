/** Whether `zone` is an IANA time zone this runtime knows (e.g. Europe/London). */
export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The time zone Storm assumes when none is given (schedules, the morning brief, the weekly review): the runtime's own.
 * On the server that is the TZ environment variable (Node follows it; the containers get it from .env), else the
 * host's zone; in the browser, the browser's. UTC when the runtime doesn't know.
 */
export function defaultTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return zone && isTimeZone(zone) ? zone : "UTC";
}

/** How far `timeZone`'s clock is ahead of UTC at an instant, in ms. */
function offsetAt(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant a day (YYYY-MM-DD) starts in `timeZone`: its midnight there, not UTC's. A day after it, with `days`. Read
 * twice, as the clocks may change on that day.
 */
export function dayStartIn(day: string, timeZone: string, days = 0): Date {
  const [year, month, date] = day.split("-").map(Number);
  const wall = Date.UTC(year, month - 1, date + days);
  const guess = wall - offsetAt(wall, timeZone);
  return new Date(wall - offsetAt(guess, timeZone));
}
