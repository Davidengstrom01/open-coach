import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { healthDays, meals, nutritionTargets, plannedSessions, strengthSets, tests, trainingSessions, waterLogs, type Db } from "@open-coach/db";
import { addDays } from "./time.js";

const avg = (xs: (number | null | undefined)[]) => {
  const v = xs.filter((x): x is number => x != null && Number.isFinite(x));
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
};
const r1 = (v: number) => Math.round(v * 10) / 10;

async function trainingTotals(db: Db, userId: string, from: string, to: string) {
  const rows = await db.select().from(trainingSessions).where(and(eq(trainingSessions.userId, userId), gte(trainingSessions.date, from), lte(trainingSessions.date, to))).orderBy(asc(trainingSessions.date));
  const bySport: Record<string, { sessions: number; minutes: number; km: number; load: number }> = {};
  for (const r of rows) {
    const s = (bySport[r.sport] ??= { sessions: 0, minutes: 0, km: 0, load: 0 });
    s.sessions++;
    s.minutes += Math.round((r.durationS ?? 0) / 60);
    s.km = r1(s.km + (r.distanceM ?? 0) / 1000);
    s.load = Math.round(s.load + (r.trainingLoad ?? 0));
  }
  const sum = (k: "minutes" | "km" | "load") => r1(Object.values(bySport).reduce((a, s) => a + s[k], 0));
  return { rows, bySport, sessions: rows.length, minutes: sum("minutes"), km: sum("km"), load: sum("load"), avgRpe: avg(rows.map((r) => r.rpe)) };
}

/**
 * Everything the weekly review needs, computed here so even a small model
 * gets the numbers right: training against the plan and against last week,
 * tests, food against targets, recovery and weight.
 */
export async function weekSummary(db: Db, userId: string, weekStart: string) {
  const weekEnd = addDays(weekStart, 6);
  const prevStart = addDays(weekStart, -7);
  const [cur, prev] = await Promise.all([trainingTotals(db, userId, weekStart, weekEnd), trainingTotals(db, userId, prevStart, addDays(weekStart, -1))]);

  const planned = await db.select().from(plannedSessions).where(and(eq(plannedSessions.userId, userId), gte(plannedSessions.date, weekStart), lte(plannedSessions.date, weekEnd))).orderBy(asc(plannedSessions.date));
  const doneIds = new Set(cur.rows.map((r) => r.plannedSessionId).filter(Boolean));
  const plan = {
    planned: planned.length,
    done: planned.filter((p) => p.status === "done" || doneIds.has(p.id)).length,
    skipped: planned.filter((p) => p.status === "skipped").map((p) => `${p.date} ${p.title}`),
    missed: planned.filter((p) => p.status === "planned" && !doneIds.has(p.id)).map((p) => `${p.date} ${p.title}`),
  };

  const ids = cur.rows.map((r) => r.id);
  const weekSets = ids.length ? (await db.select().from(strengthSets).where(inArray(strengthSets.sessionId, ids))).filter((s) => !s.isWarmup) : [];
  const strengthVolumeKg = Math.round(weekSets.reduce((a, s) => a + (s.reps ?? 0) * (s.weightKg ?? 0), 0));

  const testRows = await db.select().from(tests).where(and(eq(tests.userId, userId), gte(tests.date, weekStart), lte(tests.date, weekEnd)));

  const mealRows = await db.select().from(meals).where(and(eq(meals.userId, userId), gte(meals.date, weekStart), lte(meals.date, weekEnd)));
  const water = await db.select().from(waterLogs).where(and(eq(waterLogs.userId, userId), gte(waterLogs.date, weekStart), lte(waterLogs.date, weekEnd)));
  const days = new Map<string, { kcal: number; protein: number }>();
  for (const m of mealRows) {
    const d = days.get(m.date) ?? { kcal: 0, protein: 0 };
    d.kcal += m.kcal ?? 0;
    d.protein += m.proteinG ?? 0;
    days.set(m.date, d);
  }
  const waterDays = new Map<string, number>();
  for (const w of water) waterDays.set(w.date, (waterDays.get(w.date) ?? 0) + w.ml);
  const [targets] = await db.select().from(nutritionTargets).where(eq(nutritionTargets.userId, userId)).limit(1);

  const health = await db.select().from(healthDays).where(and(eq(healthDays.userId, userId), gte(healthDays.date, weekStart), lte(healthDays.date, weekEnd))).orderBy(asc(healthDays.date));
  const prevHealth = await db.select().from(healthDays).where(and(eq(healthDays.userId, userId), gte(healthDays.date, prevStart), lte(healthDays.date, addDays(weekStart, -1))));
  const weights = health.filter((h) => h.weightKg != null);

  const delta = (a: number | null, b: number | null) => (a == null || b == null ? null : r1(a - b));
  return {
    week: { start: weekStart, end: weekEnd },
    training: {
      sessions: cur.sessions,
      minutes: cur.minutes,
      km: cur.km,
      load: cur.load,
      avg_rpe: cur.avgRpe,
      by_sport: cur.bySport,
      vs_last_week: { sessions: cur.sessions - prev.sessions, minutes: cur.minutes - prev.minutes, km: r1(cur.km - prev.km), load: r1(cur.load - prev.load) },
      strength_volume_kg: strengthVolumeKg,
      sessions_list: cur.rows.map((r) => `${r.date} ${r.sport}${r.title ? ` ${r.title}` : ""}${r.durationS ? ` ${Math.round(r.durationS / 60)} min` : ""}${r.distanceM ? ` ${r1(r.distanceM / 1000)} km` : ""}${r.rpe ? ` RPE ${r.rpe}` : ""}`),
    },
    plan,
    tests: testRows.map((t) => `${t.date} ${t.name}: ${t.value} ${t.unit}`),
    nutrition: {
      days_logged: days.size,
      avg_kcal: days.size ? Math.round([...days.values()].reduce((a, d) => a + d.kcal, 0) / days.size) : null,
      avg_protein_g: days.size ? Math.round([...days.values()].reduce((a, d) => a + d.protein, 0) / days.size) : null,
      avg_water_ml: waterDays.size ? Math.round([...waterDays.values()].reduce((a, b) => a + b, 0) / waterDays.size) : null,
      targets: targets ? { kcal: targets.kcal, protein_g: targets.proteinG, water_ml: targets.waterMl } : null,
    },
    recovery: {
      avg_sleep_h: avg(health.map((h) => (h.sleepS != null ? h.sleepS / 3600 : null))),
      avg_hrv_ms: avg(health.map((h) => h.hrvMs)),
      avg_resting_hr: avg(health.map((h) => h.restingHr)),
      avg_readiness: avg(health.map((h) => h.readiness)),
      vs_last_week: {
        sleep_h: delta(avg(health.map((h) => (h.sleepS != null ? h.sleepS / 3600 : null))), avg(prevHealth.map((h) => (h.sleepS != null ? h.sleepS / 3600 : null)))),
        hrv_ms: delta(avg(health.map((h) => h.hrvMs)), avg(prevHealth.map((h) => h.hrvMs))),
        resting_hr: delta(avg(health.map((h) => h.restingHr)), avg(prevHealth.map((h) => h.restingHr))),
      },
    },
    weight: weights.length ? { first: weights[0]!.weightKg, last: weights.at(-1)!.weightKg, change_kg: delta(weights.at(-1)!.weightKg, weights[0]!.weightKg) } : null,
  };
}
