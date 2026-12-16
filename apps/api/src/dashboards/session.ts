import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { routes, settings, strengthSets, trainingSessions, type Db } from "@open-coach/db";
import type { RoutePoint } from "../garmin/bridge.js";

export const PRIVACY_CHOICES = [0, 100, 200, 500] as const;
export const DEFAULT_PRIVACY_M = 200;
const STANDING_MS = 0.3; // slower than this between points counts as a stop

export interface Split { n: number; km: number; seconds: number; avgHr: number | null; ascent: number }

/** Climb with a 2 m hysteresis, so GPS and barometer noise doesn't add up to hills. */
export function climb(eles: (number | null)[]) {
  let up = 0, down = 0, ref: number | null = null, last: number | null = null;
  for (const e of eles) {
    if (e == null) continue;
    last = e;
    if (ref == null) ref = e;
    else if (e - ref >= 2) (up += e - ref), (ref = e);
    else if (ref - e >= 2) (down += ref - e), (ref = e);
  }
  // What's left at the end is real if it carries on: a climb to the finish line counts in full.
  if (last != null && ref != null) last > ref ? (up += last - ref) : (down += ref - last);
  return { ascent: Math.round(up), descent: Math.round(down) };
}

/** Per-km splits on moving time: pauses and standing still are left out. */
export function splits(points: RoutePoint[], every = 1000): Split[] {
  const out: Split[] = [];
  let mark = every, start = 0, moving = 0, hrSum = 0, hrN = 0, eles: (number | null)[] = [points[0]?.[2] ?? null];
  for (let k = 1; k < points.length; k++) {
    const a = points[k - 1]!, b = points[k]!;
    const dd = b[3] - a[3], dt = b[4] - a[4];
    if (dt > 0 && !b[6] && dd / dt >= STANDING_MS) moving += dt;
    if (b[5]) (hrSum += b[5]), hrN++;
    eles.push(b[2]);
    while (b[3] >= mark) {
      out.push({ n: out.length + 1, km: (mark - start) / 1000, seconds: Math.round(moving), avgHr: hrN ? Math.round(hrSum / hrN) : null, ascent: climb(eles).ascent });
      start = mark;
      mark += every;
      moving = 0, hrSum = 0, hrN = 0, eles = [b[2]];
    }
  }
  const rest = (points.at(-1)?.[3] ?? 0) - start;
  if (rest >= 100 && moving > 0) out.push({ n: out.length + 1, km: Math.round(rest) / 1000, seconds: Math.round(moving), avgHr: hrN ? Math.round(hrSum / hrN) : null, ascent: climb(eles).ascent });
  return out;
}

/** Cut the first and last `hideM` metres, so a shared map doesn't show where the user lives. */
export function trim(points: RoutePoint[], hideM: number) {
  const total = points.at(-1)?.[3] ?? 0;
  if (!hideM) return points;
  if (total < 2 * hideM + 200) return [];
  return points.filter((p) => p[3] >= hideM && p[3] <= total - hideM);
}

/** About `n` evenly spread points of [distance m, elevation, heart rate] for the profile chart. */
export function profile(points: RoutePoint[], n = 200) {
  const step = Math.max(1, Math.floor(points.length / n));
  return points.filter((_, k) => k % step === 0 || k === points.length - 1).map((p) => [p[3], p[2], p[5]] as const);
}

export async function privacyMeters(db: Db, userId: string) {
  const [s] = await db.select().from(settings).where(eq(settings.userId, userId));
  const v = (s?.data as { route_privacy_m?: number } | undefined)?.route_privacy_m;
  return typeof v === "number" ? v : DEFAULT_PRIVACY_M;
}

export async function sessionRoutes(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;

  app.get<{ Params: { id: string } }>("/api/sessions/:id", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
    const u = req.user.id;
    const [s] = await db
      .select()
      .from(trainingSessions)
      .where(and(eq(trainingSessions.id, req.params.id), eq(trainingSessions.userId, u)))
      .catch(() => []);
    if (!s) return reply.code(404).send({ error: "not_found" });
    const [r] = await db.select().from(routes).where(eq(routes.sessionId, s.id));
    const sets = await db.select().from(strengthSets).where(eq(strengthSets.sessionId, s.id)).orderBy(asc(strengthSets.setIndex));
    const pts = (r?.points as RoutePoint[] | undefined) ?? [];
    const hideM = await privacyMeters(db, u);
    const shown = trim(pts, hideM);
    const m = s.metrics as { moving_s?: number };
    return {
      id: s.id,
      date: s.date,
      sport: s.sport,
      title: s.title,
      minutes: s.durationS ? Math.round(s.durationS / 60) : null,
      movingS: m?.moving_s ?? null,
      km: s.distanceM ? Math.round(s.distanceM / 10) / 100 : null,
      avgHr: s.avgHr,
      maxHr: s.maxHr,
      rpe: s.rpe,
      load: s.trainingLoad,
      calories: s.calories,
      notes: s.notes,
      fromGarmin: !!s.garminActivityId,
      sets: sets.map((x) => ({ exercise: x.exercise, reps: x.reps, weightKg: x.weightKg, warmup: x.isWarmup })),
      route: pts.length
        ? {
            line: shown.map((p) => [p[0], p[1]]),
            hiddenM: hideM,
            tooShortToShow: !shown.length,
            ...climb(pts.map((p) => p[2])),
            splits: splits(pts),
            profile: profile(pts),
          }
        : null,
    };
  });

  app.get("/api/settings/route-privacy", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
    return { meters: await privacyMeters(db, req.user.id), choices: PRIVACY_CHOICES };
  });

  app.put<{ Body: { meters: number } }>(
    "/api/settings/route-privacy",
    { schema: { body: { type: "object", required: ["meters"], properties: { meters: { enum: [...PRIVACY_CHOICES] } }, additionalProperties: false } } },
    async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
      const u = req.user.id;
      const [s] = await db.select().from(settings).where(eq(settings.userId, u));
      const data = { ...((s?.data as object) ?? {}), route_privacy_m: req.body.meters };
      await db.insert(settings).values({ userId: u, data }).onConflictDoUpdate({ target: settings.userId, set: { data } });
      return { meters: req.body.meters };
    },
  );
}
