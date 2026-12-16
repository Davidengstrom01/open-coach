import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  goals,
  healthDays,
  messages,
  meals,
  nutritionTargets,
  plannedSessions,
  strengthSets,
  tests,
  trainingSessions,
  waterLogs,
  type Db,
} from "@open-coach/db";
import { addDays, localDate } from "../coach/time.js";
import { seasonOverview } from "../coach/season.js";

/** Monday of the week that contains `date` (YYYY-MM-DD). */
export function weekStart(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Mon = 0
  return addDays(date, -dow);
}

/** Estimated one-rep max (Epley); only trustworthy up to about 10 reps. */
export function e1rm(weightKg: number, reps: number): number | null {
  if (!weightKg || !reps || reps < 1 || reps > 10) return null;
  return reps === 1 ? weightKg : Math.round(weightKg * (1 + reps / 30) * 10) / 10;
}

const num = (v: unknown) => (v == null ? null : Number(v));

/** What the dashboard needs to show "Send to watch" / "On your watch". */
function watchSummary(details: unknown) {
  const w = (details as { watch?: { status: string; spec: { name: string }; estimated_s: number; warnings: string[] } } | null)?.watch;
  return w ? { status: w.status, name: w.spec.name, minutes: Math.round(w.estimated_s / 60), warnings: w.warnings } : null;
}

export async function dashboardRoutes(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
  };
  const today = (req: FastifyRequest) => localDate(req.user!.timezone);

  app.get("/api/dashboard/training", { preHandler: requireUser }, async (req) => {
    const u = req.user!.id;
    const t = today(req);
    const monday = weekStart(t);
    const from = addDays(monday, -7 * 7); // 8 weeks incl. this one
    const [sessions, planned, testRows, activeGoals] = await Promise.all([
      db.select().from(trainingSessions).where(and(eq(trainingSessions.userId, u), gte(trainingSessions.date, from))).orderBy(desc(trainingSessions.date)),
      db.select().from(plannedSessions).where(and(eq(plannedSessions.userId, u), gte(plannedSessions.date, monday), lte(plannedSessions.date, addDays(t, 7)))).orderBy(asc(plannedSessions.date)),
      db.select().from(tests).where(eq(tests.userId, u)).orderBy(asc(tests.date)),
      db.select().from(goals).where(and(eq(goals.userId, u), eq(goals.status, "active"))),
    ]);

    const weeks: { start: string; bySport: Record<string, number>; total: number }[] = [];
    for (let i = 7; i >= 0; i--) weeks.push({ start: addDays(monday, -7 * i), bySport: {}, total: 0 });
    for (const s of sessions) {
      const w = weeks.find((x) => x.start === weekStart(s.date));
      const min = Math.round((s.durationS ?? 0) / 60);
      if (!w || !min) continue;
      w.bySport[s.sport] = (w.bySport[s.sport] ?? 0) + min;
      w.total += min;
    }
    const sports = [...new Set(sessions.map((s) => s.sport))];

    const days = Array.from({ length: 7 }, (_, i) => {
      const date = addDays(monday, i);
      return {
        date,
        done: sessions.filter((s) => s.date === date).map((s) => ({ sport: s.sport, title: s.title })),
        planned: planned.filter((p) => p.date === date).map((p) => ({ sport: p.sport, title: p.title, status: p.status })),
      };
    });

    const byTest = new Map<string, { date: string; value: number; unit: string }[]>();
    for (const r of testRows) byTest.set(r.name, [...(byTest.get(r.name) ?? []), { date: r.date, value: Number(r.value), unit: r.unit }]);

    // Load and distance per week, from Garmin's training load where the watch recorded it.
    const loadWeeks = weeks.map((w) => {
      const inWeek = sessions.filter((s) => weekStart(s.date) === w.start);
      return {
        start: w.start,
        load: Math.round(inWeek.reduce((a, s) => a + (s.trainingLoad ?? 0), 0)),
        km: Math.round(inWeek.reduce((a, s) => a + (s.distanceM ?? 0), 0) / 100) / 10,
      };
    });

    /**
     * A goal's results: tests logged with its id, or whose name shares its first three words with
     * one of the goal's test names ("400 m swim TT" ~ "400 m swim time trial (m:ss)").
     */
    const words = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").slice(0, 3).join(" ");
    const goalTests = (g: (typeof activeGoals)[number]) => {
      const keys = ((g.tests as string[]) ?? []).map(words);
      return [...byTest.entries()]
        .filter(([name]) => testRows.some((r) => r.name === name && r.goalId === g.id) || keys.includes(words(name)))
        .map(([name, history]) => ({ name, latest: history.at(-1)!, first: history[0]!, count: history.length }));
    };

    const thisWeek = sessions.filter((s) => s.date >= monday);
    const o = await seasonOverview(db, u, t);
    const [review] = await db.select().from(messages).where(and(eq(messages.userId, u), eq(messages.kind, "weekly_review"))).orderBy(desc(messages.id)).limit(1);
    const ev = (e: (typeof o.upcoming)[number] | (typeof o.recent)[number]) => ({ id: e.id, name: e.name, date: e.date, sport: e.sport, priority: e.priority, format: e.format, target: e.target, result: e.result, status: e.status });
    return {
      today: t,
      season: o.season
        ? {
            name: o.season.name,
            startsOn: o.season.startsOn,
            endsOn: o.season.endsOn,
            focus: o.season.focus,
            isCurrent: o.season.isCurrent,
            phase: o.phase && { name: o.phase.name, kind: o.phase.kind, focus: o.phase.focus, week: o.phase.week, weeks: o.phase.weeks, endsOn: o.phase.endsOn, weeklyHours: o.phase.weeklyHours },
            phases: o.phases.map((p) => ({ name: p.name, kind: p.kind, startsOn: p.startsOn, endsOn: p.endsOn, focus: p.focus })),
          }
        : null,
      events: o.upcoming.map((e) => ({ ...ev(e), daysTo: e.daysTo })),
      pastEvents: o.recent.map(ev),
      review: review ? { at: review.createdAt, content: review.content } : null,
      goals: activeGoals.map((g) => ({ id: g.id, title: g.title, horizon: g.horizon, deadline: g.deadline, tests: (g.tests as string[]) ?? [], metrics: (g.metrics as string[]) ?? [], results: goalTests(g) })),
      loadWeeks,
      week: { sessions: thisWeek.length, minutes: Math.round(thisWeek.reduce((a, s) => a + (s.durationS ?? 0), 0) / 60), plannedLeft: planned.filter((p) => p.date >= t && p.date <= addDays(monday, 6) && p.status === "planned" && p.sport !== "rest").length, days },
      upcoming: planned.filter((p) => p.date >= t).map((p) => ({ id: p.id, date: p.date, sport: p.sport, title: p.title, purpose: p.purpose, status: p.status, details: (p.details as { description?: string })?.description ?? null, reason: (p.details as { change_reason?: string })?.change_reason ?? null, watch: watchSummary(p.details) })),
      weeks,
      sports,
      recent: sessions.slice(0, 12).map((s) => ({
        id: s.id,
        date: s.date,
        sport: s.sport,
        title: s.title,
        minutes: s.durationS ? Math.round(s.durationS / 60) : null,
        km: s.distanceM ? Math.round(s.distanceM / 10) / 100 : null,
        avgHr: s.avgHr,
        rpe: s.rpe,
        load: s.trainingLoad,
      })),
      tests: [...byTest.entries()].map(([name, history]) => ({ name, latest: history.at(-1)!, history })),
    };
  });

  app.get("/api/dashboard/strength", { preHandler: requireUser }, async (req) => {
    const u = req.user!.id;
    const t = today(req);
    const rows = await db
      .select({ date: trainingSessions.date, sessionId: strengthSets.sessionId, title: trainingSessions.title, exercise: strengthSets.exercise, setIndex: strengthSets.setIndex, reps: strengthSets.reps, weightKg: strengthSets.weightKg, isWarmup: strengthSets.isWarmup })
      .from(strengthSets)
      .innerJoin(trainingSessions, eq(trainingSessions.id, strengthSets.sessionId))
      .where(eq(strengthSets.userId, u))
      .orderBy(asc(trainingSessions.date), asc(strengthSets.setIndex));

    const cut = addDays(t, -28);
    const prev = addDays(t, -56);
    const lifts = new Map<string, { history: Map<string, number>; best: { weightKg: number; reps: number; date: string } | null; recent: number | null; before: number | null; sets: number }>();
    for (const r of rows) {
      if (r.isWarmup) continue;
      const l = lifts.get(r.exercise) ?? { history: new Map(), best: null, recent: null, before: null, sets: 0 };
      l.sets++;
      const w = num(r.weightKg);
      const est = w && r.reps ? e1rm(w, r.reps) : null;
      if (est) {
        l.history.set(r.date, Math.max(l.history.get(r.date) ?? 0, est));
        if (r.date >= cut) l.recent = Math.max(l.recent ?? 0, est);
        else if (r.date >= prev) l.before = Math.max(l.before ?? 0, est);
      }
      if (w && r.reps && (!l.best || w > l.best.weightKg || (w === l.best.weightKg && r.reps > l.best.reps))) l.best = { weightKg: w, reps: r.reps, date: r.date };
      lifts.set(r.exercise, l);
    }

    // Volume (reps × kg) per week, last 8 weeks.
    const monday = weekStart(t);
    const volume = Array.from({ length: 8 }, (_, i) => ({ start: addDays(monday, -7 * (7 - i)), kg: 0, sets: 0 }));
    for (const r of rows) {
      if (r.isWarmup) continue;
      const w = volume.find((v) => v.start === weekStart(r.date));
      if (!w) continue;
      w.sets++;
      w.kg += (r.reps ?? 0) * (num(r.weightKg) ?? 0);
    }

    const lastSessionId = rows.at(-1)?.sessionId;
    const last = rows.filter((r) => r.sessionId === lastSessionId);
    const grouped: { exercise: string; sets: { reps: number | null; weightKg: number | null }[] }[] = [];
    for (const r of last) {
      const g = grouped.at(-1)?.exercise === r.exercise ? grouped.at(-1)! : (grouped.push({ exercise: r.exercise, sets: [] }), grouped.at(-1)!);
      g.sets.push({ reps: r.reps, weightKg: num(r.weightKg) });
    }

    return {
      lifts: [...lifts.entries()]
        .map(([exercise, l]) => ({
          exercise,
          best: l.best,
          e1rm: l.recent ?? ([...l.history.values()].at(-1) ?? null),
          change4w: l.recent && l.before ? Math.round((l.recent - l.before) * 10) / 10 : null,
          sets: l.sets,
          history: [...l.history.entries()].map(([date, value]) => ({ date, value })),
        }))
        .sort((a, b) => (b.e1rm ?? 0) - (a.e1rm ?? 0) || b.sets - a.sets),
      lastSession: last.length ? { date: last[0]!.date, title: last[0]!.title, exercises: grouped } : null,
      volume: volume.map((v) => ({ start: v.start, kg: Math.round(v.kg), sets: v.sets })),
    };
  });

  app.get<{ Querystring: { date?: string } }>(
    "/api/dashboard/diet",
    { preHandler: requireUser, schema: { querystring: { type: "object", properties: { date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } } } } },
    async (req) => {
    const u = req.user!.id;
    const t = today(req);
    const day = req.query.date && req.query.date <= t ? req.query.date : t;
    const from = addDays(t, -13);
    const [mealRows, water, target, active] = await Promise.all([
      db.select().from(meals).where(and(eq(meals.userId, u), gte(meals.date, from))).orderBy(asc(meals.eatenAt)),
      db.select().from(waterLogs).where(and(eq(waterLogs.userId, u), gte(waterLogs.date, from))),
      db.select().from(nutritionTargets).where(and(eq(nutritionTargets.userId, u), lte(nutritionTargets.validFrom, t))).orderBy(desc(nutritionTargets.validFrom)).limit(1),
      db.select({ date: healthDays.date, kcal: healthDays.activeKcal }).from(healthDays).where(and(eq(healthDays.userId, u), gte(healthDays.date, from))),
    ]);
    const days = Array.from({ length: 14 }, (_, i) => {
      const date = addDays(from, i);
      const m = mealRows.filter((r) => r.date === date);
      return {
        date,
        kcal: m.reduce((a, r) => a + (r.kcal ?? 0), 0),
        proteinG: Math.round(m.reduce((a, r) => a + (num(r.proteinG) ?? 0), 0)),
        waterMl: water.filter((w) => w.date === date).reduce((a, w) => a + w.ml, 0),
        activeKcal: active.find((a) => a.date === date)?.kcal ?? null,
        logged: m.length > 0,
      };
    });
    const dayMeals = day >= from ? mealRows.filter((r) => r.date === day) : await db.select().from(meals).where(and(eq(meals.userId, u), eq(meals.date, day))).orderBy(asc(meals.eatenAt));
    const todays = dayMeals;
    const dayWater = day >= from ? water.filter((w) => w.date === day).reduce((a, w) => a + w.ml, 0) : (await db.select().from(waterLogs).where(and(eq(waterLogs.userId, u), eq(waterLogs.date, day)))).reduce((a, w) => a + w.ml, 0);

    // Usual meals: the most repeated descriptions of the last 60 days, for one-tap logging.
    const recent = await db.select().from(meals).where(and(eq(meals.userId, u), gte(meals.date, addDays(t, -60)))).orderBy(desc(meals.eatenAt)).limit(400);
    const counts = new Map<string, { n: number; m: (typeof recent)[number] }>();
    for (const m of recent) {
      const key = m.description.trim().toLowerCase();
      const c = counts.get(key);
      counts.set(key, { n: (c?.n ?? 0) + 1, m: c?.m ?? m });
    }
    // Meals eaten at least twice first; then recent everyday-size meals (no one-off feasts).
    const all = [...counts.values()].filter((c) => c.m.kcal != null);
    const repeated = all.filter((c) => c.n >= 2).sort((a, b) => b.n - a.n || b.m.eatenAt.getTime() - a.m.eatenAt.getTime());
    const recentNormal = all.filter((c) => c.n < 2 && (c.m.kcal ?? 0) <= 1200).sort((a, b) => b.m.eatenAt.getTime() - a.m.eatenAt.getTime());
    const usual = [...repeated, ...recentNormal]
      .slice(0, 6)
      .map((c) => ({ mealId: c.m.id, name: c.m.name, description: c.m.description, kcal: c.m.kcal, proteinG: num(c.m.proteinG), times: c.n }));
    const sum = (k: "proteinG" | "carbsG" | "fatG") => Math.round(todays.reduce((a, r) => a + (num(r[k]) ?? 0), 0));
    const tg = target[0];
    return {
      today: t,
      targets: tg ? { kcal: tg.kcal, proteinG: tg.proteinG, carbsG: tg.carbsG, fatG: tg.fatG, waterMl: tg.waterMl } : null,
      date: day,
      totals: { kcal: todays.reduce((a, r) => a + (r.kcal ?? 0), 0), proteinG: sum("proteinG"), carbsG: sum("carbsG"), fatG: sum("fatG"), waterMl: dayWater },
      usual,
      meals: todays.map((r) => ({ id: r.id, at: r.eatenAt, name: r.name, description: r.description, kcal: r.kcal, proteinG: num(r.proteinG), nutritionSource: r.nutritionSource })),
      days,
    };
  },
  );

  app.get("/api/dashboard/health", { preHandler: requireUser }, async (req) => {
    const u = req.user!.id;
    const t = today(req);
    const from = addDays(t, -29);
    const rows = await db.select().from(healthDays).where(and(eq(healthDays.userId, u), gte(healthDays.date, from))).orderBy(asc(healthDays.date));
    const series = (pick: (r: (typeof rows)[number]) => number | null) =>
      rows.map((r) => ({ date: r.date, value: pick(r) })).filter((p): p is { date: string; value: number } => p.value != null && !Number.isNaN(p.value));
    const latest = (s: { date: string; value: number }[]) => s.at(-1) ?? null;
    const avg7 = (s: { date: string; value: number }[]) => {
      const recent = s.filter((p) => p.date > addDays(t, -7));
      return recent.length ? Math.round((recent.reduce((a, p) => a + p.value, 0) / recent.length) * 10) / 10 : null;
    };
    const out = {
      hrv: series((r) => num(r.hrvMs)),
      restingHr: series((r) => r.restingHr),
      sleepH: series((r) => (r.sleepS ? Math.round((r.sleepS / 3600) * 10) / 10 : null)),
      sleepScore: series((r) => r.sleepScore),
      bodyBattery: series((r) => r.bodyBattery),
      readiness: series((r) => r.readiness),
      weightKg: series((r) => num(r.weightKg)),
      steps: series((r) => r.steps),
    };
    const withBaseline = [...rows].reverse().find((r) => (r.raw as { hrv_baseline_low?: number } | null)?.hrv_baseline_low != null);
    const bl = withBaseline?.raw as { hrv_baseline_low?: number; hrv_baseline_high?: number } | undefined;
    const raw = rows.at(-1)?.raw as { readiness_note?: string } | null | undefined;
    return {
      today: t,
      series: out,
      latest: Object.fromEntries(Object.entries(out).map(([k, s]) => [k, latest(s)])),
      avg7: Object.fromEntries(Object.entries(out).map(([k, s]) => [k, avg7(s)])),
      readinessNote: rows.at(-1)?.date === t ? (raw?.readiness_note ?? null) : null,
      hrvBaseline: bl?.hrv_baseline_low != null && bl.hrv_baseline_high != null ? { low: bl.hrv_baseline_low, high: bl.hrv_baseline_high } : null,
    };
  });
}
