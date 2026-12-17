import { and, asc, eq, gte, inArray, isNotNull } from "drizzle-orm";
import { goals, healthDays, strengthSets, tests, trainingSessions, type Db } from "@open-coach/db";
import { e1rm, weekStart } from "../dashboards/routes.js";
import { addDays } from "../coach/time.js";

/**
 * A measurable goal's target, as set_goal saves it:
 * { source, name?, value, unit, direction, baseline?, baseline_date? }
 * - test: a benchmark test by name (times in seconds, unit "s")
 * - weight: body weight in kg
 * - e1rm: estimated 1RM of an exercise (name = exercise)
 * - weekly_km / weekly_minutes / weekly_sessions: per week, optionally for one sport (name)
 */
export type Source = "test" | "weight" | "e1rm" | "weekly_km" | "weekly_minutes" | "weekly_sessions";
export interface Target {
  source: Source;
  name?: string;
  value?: number;
  unit: string;
  direction: "up" | "down";
  baseline?: number;
  baseline_date?: string;
}
export const SOURCES: Source[] = ["test", "weight", "e1rm", "weekly_km", "weekly_minutes", "weekly_sessions"];

type Goal = typeof goals.$inferSelect;
type Pt = { date: string; value: number };

/** Read a goal's target, including the older free-form shape ({ metric: "weight_kg", start: {...} }). */
export function readTarget(g: Goal): Target | null {
  const t = g.target as Record<string, unknown> | null;
  if (!t) return null;
  if (typeof t.source === "string" && SOURCES.includes(t.source as Source)) return t as unknown as Target;
  if (t.metric === "weight_kg") {
    const start = t.start as { date?: string; weight_kg?: number } | undefined;
    return {
      source: "weight",
      unit: "kg",
      direction: t.direction === "up" ? "up" : "down",
      value: typeof t.value === "number" ? t.value : undefined,
      baseline: start?.weight_kg,
      baseline_date: start?.date,
    };
  }
  return null;
}

const words = (s: string) => s.toLowerCase().replace(/\(.*?\)/g, "").replace(/[^\p{L}\p{N} ]+/gu, " ").split(/\s+/).filter(Boolean);
/** "400 m swim TT" matches "400 m swim time trial (m:ss)": same leading words. */
export function sameTest(a: string, b: string) {
  const x = words(a), y = words(b);
  const n = Math.min(3, x.length, y.length);
  return n > 0 && x.slice(0, n).join(" ") === y.slice(0, n).join(" ");
}

async function series(db: Db, userId: string, goal: Goal, t: Target, today: string): Promise<{ points: Pt[]; weekly: boolean }> {
  if (t.source === "test") {
    const rows = await db.select().from(tests).where(eq(tests.userId, userId)).orderBy(asc(tests.date));
    return { weekly: false, points: rows.filter((r) => r.goalId === goal.id || (t.name && sameTest(r.name, t.name))).map((r) => ({ date: r.date, value: r.value })) };
  }
  if (t.source === "weight") {
    const rows = await db.select({ date: healthDays.date, v: healthDays.weightKg }).from(healthDays).where(and(eq(healthDays.userId, userId), isNotNull(healthDays.weightKg))).orderBy(asc(healthDays.date));
    return { weekly: false, points: rows.map((r) => ({ date: r.date, value: r.v! })) };
  }
  if (t.source === "e1rm") {
    const sets = await db
      .select({ date: trainingSessions.date, exercise: strengthSets.exercise, reps: strengthSets.reps, kg: strengthSets.weightKg, warm: strengthSets.isWarmup })
      .from(strengthSets)
      .innerJoin(trainingSessions, eq(strengthSets.sessionId, trainingSessions.id))
      .where(eq(strengthSets.userId, userId))
      .orderBy(asc(trainingSessions.date));
    const best = new Map<string, number>();
    for (const s of sets) {
      if (s.warm || !t.name || !sameTest(s.exercise, t.name)) continue;
      const v = e1rm(s.kg ?? 0, s.reps ?? 0);
      if (v != null && v > (best.get(s.date) ?? 0)) best.set(s.date, v);
    }
    return { weekly: false, points: [...best].map(([date, value]) => ({ date, value })) };
  }
  // Weekly totals over the last 12 complete weeks plus this one.
  const monday = weekStart(today);
  const from = addDays(monday, -7 * 12);
  const rows = await db.select().from(trainingSessions).where(and(eq(trainingSessions.userId, userId), gte(trainingSessions.date, from))).orderBy(asc(trainingSessions.date));
  const sport = t.name?.toLowerCase();
  const weeks = new Map<string, number>();
  for (let k = 12; k >= 0; k--) weeks.set(addDays(monday, -7 * k), 0);
  for (const r of rows) {
    if (sport && r.sport.toLowerCase() !== sport) continue;
    const w = weekStart(r.date);
    const add = t.source === "weekly_km" ? (r.distanceM ?? 0) / 1000 : t.source === "weekly_minutes" ? (r.durationS ?? 0) / 60 : 1;
    weeks.set(w, (weeks.get(w) ?? 0) + add);
  }
  return { weekly: true, points: [...weeks].map(([date, v]) => ({ date, value: Math.round(v * 10) / 10 })) };
}

export interface Progress {
  target: Target;
  points: Pt[];
  weekly: boolean;
  baseline: Pt | null;
  latest: Pt | null;
  /** 0–1 of the way from baseline to target (can be below 0 when going the wrong way). */
  fraction: number | null;
  /** Where the user would be today on a straight line from baseline to target by the deadline. */
  expectedFraction: number | null;
  /** measuring: a result exists but there's no trend or pace to judge yet. */
  status: "achieved" | "ahead" | "on_track" | "behind" | "measuring" | "no_data" | "no_target";
}

export async function goalProgress(db: Db, userId: string, goal: Goal, today: string): Promise<Progress | null> {
  const t = readTarget(goal);
  if (!t) return null;
  const { points, weekly } = await series(db, userId, goal, t, today);
  // For weekly targets the latest complete week counts, not the week in progress.
  const done = weekly ? points.filter((p) => p.date < weekStart(today)) : points;
  const latest = done.at(-1) ?? null;
  const baseline: Pt | null = t.baseline != null ? { date: t.baseline_date ?? goal.createdAt.toISOString().slice(0, 10), value: t.baseline } : weekly ? null : (points[0] ?? null);

  let fraction: number | null = null;
  let expectedFraction: number | null = null;
  let status: Progress["status"] = "no_data";
  if (t.value == null) status = latest ? "no_target" : "no_data";
  else if (latest) {
    const reached = t.direction === "down" ? latest.value <= t.value : latest.value >= t.value;
    if (baseline && baseline.value !== t.value) fraction = (latest.value - baseline.value) / (t.value - baseline.value);
    if (baseline && goal.deadline && goal.deadline > baseline.date) {
      const span = Date.parse(goal.deadline) - Date.parse(baseline.date);
      expectedFraction = Math.min(1, Math.max(0, (Date.parse(today) - Date.parse(baseline.date)) / span));
    }
    if (weekly) status = reached ? "on_track" : "behind"; // a weekly amount is met week by week, never done for good
    else if (reached) status = "achieved";
    else if (fraction != null && expectedFraction != null) status = fraction >= expectedFraction + 0.1 ? "ahead" : fraction >= expectedFraction - 0.1 ? "on_track" : "behind";
    else if (fraction != null && fraction !== 0) status = fraction > 0 ? "on_track" : "behind"; // no deadline: moving the right way counts
    else status = "measuring";
  }
  const r3 = (v: number | null) => (v == null ? null : Math.round(v * 1000) / 1000);
  return { target: t, points, weekly, baseline, latest, fraction: r3(fraction), expectedFraction: r3(expectedFraction), status };
}

export async function activeGoalsWithProgress(db: Db, userId: string, today: string) {
  const rows = await db.select().from(goals).where(and(eq(goals.userId, userId), inArray(goals.status, ["active", "achieved"]))).orderBy(asc(goals.createdAt));
  return Promise.all(rows.map(async (g) => ({ goal: g, progress: await goalProgress(db, userId, g, today) })));
}

/** How a main goal stands, from its sub-goals. */
export function rollUp(subs: (Progress | null)[]) {
  const measured = subs.filter((p): p is Progress => !!p && p.target.value != null && p.status !== "no_data");
  const fractions = measured.map((p) => (p.status === "achieved" ? 1 : Math.min(1, Math.max(0, p.fraction ?? 0))));
  return {
    total: subs.length,
    measured: measured.length,
    achieved: measured.filter((p) => p.status === "achieved").length,
    onTrack: measured.filter((p) => ["achieved", "ahead", "on_track"].includes(p.status)).length,
    behind: measured.filter((p) => p.status === "behind").length,
    fraction: fractions.length ? Math.round((fractions.reduce((a, b) => a + b, 0) / fractions.length) * 1000) / 1000 : null,
  };
}
