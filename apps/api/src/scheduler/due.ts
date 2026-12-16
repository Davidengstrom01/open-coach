/** When a reminder should fire today, as an instant, in the user's own time zone. */

/** Offset of `tz` from UTC at `at`, in minutes (Stockholm in winter: +60). */
function tzOffsetMinutes(tz: string, at: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - at.getTime()) / 60000);
}

/** The instant of local `date` (YYYY-MM-DD) at `hhmm` in `tz`, handling daylight saving. */
export function zonedInstant(date: string, hhmm: string, tz: string): Date {
  const [h, m] = hhmm.split(":").map(Number);
  const guess = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), h!, m!);
  let t = guess - tzOffsetMinutes(tz, new Date(guess)) * 60000;
  t = guess - tzOffsetMinutes(tz, new Date(t)) * 60000; // second pass settles DST edges
  return new Date(t);
}

export function localDate(tz: string, at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** ISO weekday 1 (Mon) – 7 (Sun) of a local date. */
export function isoWeekday(date: string): number {
  const d = new Date(`${date}T12:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
}

/** A late check-in still makes sense for this long (e.g. after a restart); after that it's skipped. */
export const GRACE_MS = 45 * 60 * 1000;

export interface ReminderLike {
  timeOfDay: string | null;
  days: number[];
  enabled: boolean;
  lastFiredAt: Date | null;
}

/** Returns today's scheduled instant if the reminder should fire now, else null. */
export function dueAt(r: ReminderLike, now: Date, tz: string): Date | null {
  if (!r.enabled || !r.timeOfDay) return null;
  const today = localDate(tz, now);
  if (r.days.length && !r.days.includes(isoWeekday(today))) return null;
  const at = zonedInstant(today, r.timeOfDay, tz);
  if (now < at || now.getTime() - at.getTime() > GRACE_MS) return null;
  if (r.lastFiredAt && r.lastFiredAt >= at) return null;
  return at;
}
