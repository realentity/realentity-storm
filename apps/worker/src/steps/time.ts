const OFFSET = /(Z|[+-]\d{2}:\d{2})$/;
const DAY_MS = 86_400_000;

/** Whether an ISO date-time names its offset (2026-11-12T10:00:00+02:00, …Z) or is a wall-clock time. */
export function hasOffset(text: string): boolean {
  return OFFSET.test(text);
}

/**
 * The instant an ISO 8601 date-time stands for: with an offset as it says, without one as the wall-clock time in
 * `timeZone` (2026-11-12T10:00 in Europe/Sofia is 08:00Z). Daylight saving is read from the zone itself. M73-T4: at a
 * change of offset, as calendars and Temporal read it, in every zone: a time the clocks skip is moved forward by the
 * gap (03:30 on the night they go forward is 04:30), a time they go through twice is the first one.
 */
export function toInstant(text: string, timeZone: string): Date {
  if (hasOffset(text)) return new Date(text);
  const [date = "", time = ""] = text.split("T");
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute, second = "0"] = time.split(":");
  const wall = Date.UTC(year, month - 1, day, Number(hour), Number(minute), Math.floor(Number(second)));
  // The zone's offsets a day before and a day after: the same but on a day its clocks change.
  const before = offsetOf(wall - DAY_MS, timeZone);
  const after = offsetOf(wall + DAY_MS, timeZone);
  const fits = [before, after].map((offset) => wall - offset).filter((instant) => wall - offsetOf(instant, timeZone) === instant);
  // None: the clocks skipped it, read by the offset before the change (later by the gap). Two: the earlier.
  return new Date(fits.length > 0 ? Math.min(...fits) : wall - before);
}

/** M73-T4: the date (YYYY-MM-DD) in `timeZone` at an instant: today there, not in UTC. */
export function dateIn(timeZone: string, at: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The time of day (HH:MM, 00:00 to 23:59) in `timeZone` at an instant: what a clock there shows. */
export function timeIn(timeZone: string, at: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("hour")}:${get("minute")}`;
}

/** How far `timeZone`'s clock is ahead of UTC at an instant, in ms. */
function offsetOf(ms: number, timeZone: string): number {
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

/** "7d", "36h", "30m" in ms: a day is 24 hours, also across a change of the clocks (M73-T4). */
export function durationMs(text: string): number {
  const amount = Number(text.slice(0, -1));
  const unit = text.slice(-1);
  return amount * (unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 60_000);
}
