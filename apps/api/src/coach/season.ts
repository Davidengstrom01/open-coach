import { and, asc, eq, gte, inArray, lte, ne } from "drizzle-orm";
import { events, goals, seasonPhases, seasons, type Db } from "@open-coach/db";

/** Whole days from `a` to `b` (YYYY-MM-DD). */
export function daysBetween(a: string, b: string) {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

export const PHASE_KINDS = ["base", "build", "peak", "taper", "competition", "recovery", "transition", "off_season", "other"] as const;

/**
 * Where the user is in the long run: the current (or next) season and its phase,
 * coming events and long-term goals. Sport-neutral: phases and events are
 * whatever the user's sport needs.
 */
export async function seasonOverview(db: Db, userId: string, today: string) {
  const all = await db.select().from(seasons).where(eq(seasons.userId, userId)).orderBy(asc(seasons.startsOn));
  const current = all.find((s) => s.startsOn <= today && s.endsOn >= today) ?? null;
  const next = all.find((s) => s.startsOn > today) ?? null;
  const focus = current ?? next;

  const phases = focus
    ? await db.select().from(seasonPhases).where(eq(seasonPhases.seasonId, focus.id)).orderBy(asc(seasonPhases.startsOn))
    : [];
  const phase = phases.find((p) => p.startsOn <= today && p.endsOn >= today) ?? null;

  const upcoming = await db
    .select()
    .from(events)
    .where(and(eq(events.userId, userId), gte(events.date, today), ne(events.status, "cancelled")))
    .orderBy(asc(events.date))
    .limit(8);
  const recent = await db
    .select()
    .from(events)
    .where(and(eq(events.userId, userId), lte(events.date, today), gte(events.date, addDaysIso(today, -60))))
    .orderBy(asc(events.date));
  const longTerm = await db
    .select()
    .from(goals)
    .where(and(eq(goals.userId, userId), eq(goals.status, "active"), inArray(goals.horizon, ["long_term"])));

  const nextA = upcoming.find((e) => e.priority === "A") ?? null;
  return {
    today,
    season: focus && { ...focus, isCurrent: focus === current, dayOf: focus === current ? daysBetween(focus.startsOn, today) + 1 : null, days: daysBetween(focus.startsOn, focus.endsOn) + 1 },
    phase: phase && {
      ...phase,
      week: Math.floor(daysBetween(phase.startsOn, today) / 7) + 1,
      weeks: Math.ceil((daysBetween(phase.startsOn, phase.endsOn) + 1) / 7),
    },
    phases,
    upcoming: upcoming.map((e) => ({ ...e, daysTo: daysBetween(today, e.date) })),
    recent: recent.filter((e) => e.date < today),
    nextA: nextA && { ...nextA, daysTo: daysBetween(today, nextA.date) },
    longTermGoals: longTerm,
    seasons: all.map((s) => ({ id: s.id, name: s.name, startsOn: s.startsOn, endsOn: s.endsOn })),
  };
}

function addDaysIso(date: string, n: number) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A few lines for the coach's context. */
export function seasonFacts(o: Awaited<ReturnType<typeof seasonOverview>>): string {
  const lines: string[] = [];
  if (o.longTermGoals.length) lines.push(`Long-term goals: ${o.longTermGoals.map((g) => `${g.title}${g.deadline ? ` (by ${g.deadline})` : ""} [id ${g.id}]`).join("; ")}`);
  if (o.season) {
    const s = o.season;
    lines.push(
      `Season: ${s.name} ${s.startsOn}–${s.endsOn}${s.isCurrent ? ` (day ${s.dayOf} of ${s.days})` : " (starts later)"}${s.focus ? `, focus: ${s.focus}` : ""} [id ${s.id}]`,
    );
    if (o.phase) {
      const p = o.phase;
      lines.push(`Current phase: ${p.name} (${p.kind}), week ${p.week} of ${p.weeks}, until ${p.endsOn}${p.focus ? `; focus: ${p.focus}` : ""}${p.weeklyHours ? `; about ${p.weeklyHours} h/week` : ""}`);
    } else if (o.season.isCurrent) {
      lines.push("Current phase: none set. Suggest phases for the season when it fits (set_season_phases).");
    }
    const later = o.phases.filter((p) => o.phase ? p.startsOn > o.phase.endsOn : p.startsOn > o.today).slice(0, 3);
    if (later.length) lines.push(`Next phases: ${later.map((p) => `${p.name} from ${p.startsOn}`).join(", ")}`);
  } else {
    lines.push("Season: none planned yet. When the user has a target event or a longer goal, offer to plan a season (set_season).");
  }
  if (o.upcoming.length) {
    lines.push(`Coming events: ${o.upcoming.slice(0, 5).map((e) => `${e.date} ${e.name} (${e.priority}${e.sport ? `, ${e.sport}` : ""}, in ${e.daysTo} days)${e.target ? ` target ${e.target}` : ""} [id ${e.id}]`).join("; ")}`);
  }
  const unrecorded = o.recent.filter((e) => e.status === "planned");
  if (unrecorded.length) lines.push(`Past events without a result: ${unrecorded.map((e) => `${e.date} ${e.name} [id ${e.id}]`).join("; ")}. Ask how it went and save the result.`);
  return lines.join("\n");
}
