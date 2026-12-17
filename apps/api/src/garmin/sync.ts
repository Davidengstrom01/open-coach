import { and, desc, eq, gt, isNotNull, isNull } from "drizzle-orm";
import { auditLog, garminAccounts, healthDays, messages, plannedSessions, routes, strengthSets, trainingSessions, users, type Db } from "@open-coach/db";
import { addDays, localDate } from "../coach/time.js";
import { applyProgression, findOrCreate } from "../exercises/library.js";
import { zonedInstant } from "../scheduler/due.js";
import type { Encryptor } from "../lib/crypto.js";
import { GarminBridgeError, type GarminActivity, type GarminBridge, type GarminDay } from "./bridge.js";

/** Garmin activity types onto the app's sport names (the dashboards colour by these). */
export function sportOf(type: string | undefined): string {
  const t = (type ?? "").toLowerCase();
  if (/swim/.test(t)) return "swimming";
  if (/run/.test(t)) return "running";
  if (/strength/.test(t)) return "strength";
  if (/ski|snowboard/.test(t)) return "skiing";
  if (/cycl|bik|ride|spin/.test(t)) return "cycling";
  if (/hiit|cardio|fitness_equipment|elliptical|stair|rowing|boxing|crossfit/.test(t)) return "conditioning";
  if (/yoga|pilates|breath|mobility/.test(t)) return "mobility";
  if (/walk|hik/.test(t)) return "walking";
  return t || "other";
}

/** "2026-12-14 19:09:05" → "2026-12-14" (Garmin gives local start times). */
const dayOf = (startLocal: string | undefined) => (startLocal ?? "").slice(0, 10);

function healthValues(d: GarminDay) {
  const v: Partial<typeof healthDays.$inferInsert> = {};
  if (d.sleep_s != null) v.sleepS = Math.round(d.sleep_s);
  if (d.sleep_score != null) v.sleepScore = d.sleep_score;
  if (d.hrv_ms != null) v.hrvMs = d.hrv_ms;
  if (d.resting_hr != null) v.restingHr = d.resting_hr;
  if (d.body_battery != null) v.bodyBattery = d.body_battery;
  if (d.stress != null) v.stress = d.stress;
  if (d.steps != null) v.steps = d.steps;
  if (d.readiness != null) v.readiness = d.readiness;
  if (d.vo2max != null) v.vo2max = d.vo2max;
  if (d.training_status) v.trainingStatus = d.training_status;
  if (d.active_kcal != null) v.activeKcal = Math.round(d.active_kcal);
  if (d.weight_kg != null) v.weightKg = d.weight_kg;
  if (d.body_fat_pct != null) v.bodyFatPct = d.body_fat_pct;
  return v;
}

const RAW_KEYS: (keyof GarminDay)[] = ["deep_min", "rem_min", "awake_min", "hrv_7d_avg_ms", "hrv_status", "hrv_baseline_low", "hrv_baseline_high", "readiness_level", "readiness_note", "recovery_time_h", "acute_load"];

export interface SyncResult {
  days: number;
  newSessions: { id: string; title: string; date: string }[];
  matched: number;
}

export interface SyncOptions {
  /** How many days of recovery data to fetch, ending today (default 2: last night and the night before). */
  days?: number;
  /** How many days back to look for activities (default 3). */
  activityDays?: number;
  /** Post a receipt in the chat for each new workout (default true). */
  announce?: boolean;
}

/**
 * Pulls recovery data and workouts from Garmin into the logs. Safe to repeat: days are merged,
 * workouts are matched by Garmin id, or to a session already logged by hand (same day, same
 * sport, similar length), so nothing is logged twice. Refreshed tokens are stored again.
 */
export async function syncGarmin(db: Db, enc: Encryptor, bridge: GarminBridge, userId: string, opts: SyncOptions = {}): Promise<SyncResult> {
  const [acct] = await db.select().from(garminAccounts).where(eq(garminAccounts.userId, userId));
  if (!acct) throw new GarminBridgeError("not_connected");
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  const today = localDate(u!.timezone);
  let tokens = enc.decrypt(acct.tokensEnc);
  const saveTokens = async (next: string) => {
    if (next && next !== tokens) {
      tokens = next;
      await db.update(garminAccounts).set({ tokensEnc: enc.encrypt(next) }).where(eq(garminAccounts.userId, userId));
    }
  };

  try {
    // ---- recovery days
    const nDays = Math.min(Math.max(opts.days ?? 2, 1), 31);
    const dates = Array.from({ length: nDays }, (_, i) => addDays(today, -(nDays - 1 - i)));
    const dayRes = await bridge.days(tokens, dates);
    await saveTokens(dayRes.tokens);
    let days = 0;
    for (const d of dayRes.days) {
      const values = healthValues(d);
      if (!Object.keys(values).length) continue;
      const [existing] = await db.select().from(healthDays).where(and(eq(healthDays.userId, userId), eq(healthDays.date, d.date)));
      const raw = { ...((existing?.raw as object) ?? {}), ...Object.fromEntries(RAW_KEYS.filter((k) => d[k] != null).map((k) => [k, d[k]])), source: "garmin" };
      await db
        .insert(healthDays)
        .values({ userId, date: d.date, ...values, raw })
        .onConflictDoUpdate({ target: [healthDays.userId, healthDays.date], set: { ...values, raw } });
      days++;
    }

    // ---- workouts
    const start = addDays(today, -Math.min(Math.max(opts.activityDays ?? 3, 1), 90));
    const actRes = await bridge.activities(tokens, start, today);
    await saveTokens(actRes.tokens);
    const newSessions: SyncResult["newSessions"] = [];
    let matched = 0;
    for (const a of actRes.activities.sort((x, y) => (x.start_local ?? "").localeCompare(y.start_local ?? ""))) {
      const r = await upsertActivity(db, userId, a, u!.timezone);
      if (r === "matched") matched++;
      else if (r) newSessions.push(r);
    }

    // ---- GPS routes for outdoor workouts, a few per sync so a long backfill doesn't hammer Garmin
    await fetchRoutes(db, bridge, userId, () => tokens, saveTokens);

    if (opts.announce !== false) {
      for (const s of newSessions) {
        await db.insert(messages).values({ userId, role: "tool", kind: "receipt", toolName: "garmin_sync", receipt: `From Garmin · ${s.title} · ${s.date}`, content: JSON.stringify(s) });
      }
    }
    const summary = `${days} days, ${newSessions.length} new workouts${matched ? `, ${matched} matched` : ""}`;
    await db.update(garminAccounts).set({ lastSyncAt: new Date(), lastSyncSummary: summary, lastError: null, lastErrorAt: null }).where(eq(garminAccounts.userId, userId));
    return { days, newSessions, matched };
  } catch (err) {
    const code = err instanceof GarminBridgeError ? err.code : "sync_failed";
    await db.update(garminAccounts).set({ lastError: code, lastErrorAt: new Date() }).where(eq(garminAccounts.userId, userId));
    throw err;
  }
}

async function upsertActivity(db: Db, userId: string, a: GarminActivity, tz: string): Promise<{ id: string; title: string; date: string } | "matched" | null> {
  const date = dayOf(a.start_local);
  if (!date || !a.id) return null;
  const [known] = await db.select({ id: trainingSessions.id }).from(trainingSessions).where(eq(trainingSessions.garminActivityId, a.id));
  if (known) return null;

  const sport = sportOf(a.type);
  const minutes = (a.duration_s ?? 0) / 60;
  const fields = {
    durationS: a.duration_s != null ? Math.round(a.duration_s) : null,
    distanceM: a.distance_m ? a.distance_m : null,
    avgHr: a.avg_hr != null ? Math.round(a.avg_hr) : null,
    maxHr: a.max_hr != null ? Math.round(a.max_hr) : null,
    calories: a.calories != null ? Math.round(a.calories) : null,
    trainingLoad: a.training_load ?? null,
    garminActivityId: a.id,
    startedAt: a.start_local && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(a.start_local) ? zonedInstant(date, a.start_local.slice(11, 16), tz) : null,
  };
  const metrics = Object.fromEntries(
    Object.entries({ aerobic_te: a.aerobic_te, anaerobic_te: a.anaerobic_te, moving_s: a.moving_s, avg_speed_ms: a.avg_speed_ms, pool_length_m: a.pool_length_m, garmin_type: a.type, garmin_name: a.name }).filter(([, v]) => v != null),
  );

  // A session logged by hand (or imported) for the same workout: attach Garmin's numbers to it.
  const sameDay = await db.select().from(trainingSessions).where(and(eq(trainingSessions.userId, userId), eq(trainingSessions.date, date), eq(trainingSessions.sport, sport), isNull(trainingSessions.garminActivityId)));
  const twin = sameDay.find((s) => !s.durationS || Math.abs(s.durationS / 60 - minutes) <= 15);
  if (twin) {
    await db
      .update(trainingSessions)
      .set({ ...fields, durationS: twin.durationS ?? fields.durationS, metrics: { ...(twin.metrics as object), ...metrics } })
      .where(eq(trainingSessions.id, twin.id));
    return "matched";
  }

  const planned = (await db.select().from(plannedSessions).where(and(eq(plannedSessions.userId, userId), eq(plannedSessions.date, date), eq(plannedSessions.status, "planned")))).find(
    (p) => p.sport === sport || (p.sport === "swimrun" && (sport === "swimming" || sport === "running")),
  );
  const title = a.name && !/^(strength|running|pool swim|cycling)$/i.test(a.name) ? a.name : planned?.title ?? a.name ?? sport;
  const [row] = await db
    .insert(trainingSessions)
    .values({ userId, date, sport, title, source: "garmin", metrics, plannedSessionId: planned?.id, ...fields })
    .returning();
  if (planned) await db.update(plannedSessions).set({ status: "done" }).where(eq(plannedSessions.id, planned.id));
  if (a.sets?.length) {
    const named = a.sets.map((s) => (s.exercise ?? "exercise").toLowerCase().replace(/_/g, " "));
    const ids = new Map<string, string>();
    for (const n of new Set(named)) ids.set(n, (await findOrCreate(db, userId, n)).id);
    const logged = await db
      .insert(strengthSets)
      .values(a.sets.map((s, i) => ({ userId, sessionId: row!.id, exercise: named[i]!, exerciseId: ids.get(named[i]!), setIndex: i, reps: s.reps ?? null, weightKg: s.weight_kg ?? null })))
      .returning();
    for (const r of await applyProgression(db, userId, logged, date)) {
      const [m] = await db.insert(messages).values({ userId, role: "tool", kind: "receipt", toolName: "progression", receipt: r.receipt, toolCallId: r.auditId, content: "{}" }).returning();
      await db.update(auditLog).set({ messageId: m!.id }).where(eq(auditLog.id, r.auditId));
    }
  }
  return { id: row!.id, title, date };
}

// ---------- one shared, non-overlapping way to run a sync ----------

let deps: { db: Db; enc: Encryptor; bridge: GarminBridge } | null = null;
const running = new Map<string, Promise<SyncResult>>();

export function configureGarmin(d: { db: Db; enc: Encryptor; bridge: GarminBridge }) {
  deps = d;
}

export function isSyncing(userId: string) {
  return running.has(userId);
}

/** Runs a sync, or joins the one already running for this user. */
export function runGarminSync(userId: string, opts: SyncOptions = {}): Promise<SyncResult> {
  if (!deps) return Promise.reject(new GarminBridgeError("not_configured"));
  const current = running.get(userId);
  if (current) return current;
  const p = syncGarmin(deps.db, deps.enc, deps.bridge, userId, opts).finally(() => running.delete(userId));
  running.set(userId, p);
  return p;
}

export function garminDeps() {
  if (!deps) throw new GarminBridgeError("not_configured");
  return deps;
}

/** Activity types that never have GPS. */
const NO_GPS = /indoor|treadmill|lap_swimming|pool|virtual|strength|yoga|pilates|cardio|hiit|breathwork|elliptical|stair|rowing_machine|fitness_equipment/;
const ROUTES_PER_SYNC = 6;

async function fetchRoutes(db: Db, bridge: GarminBridge, userId: string, tokens: () => string, saveTokens: (t: string) => Promise<void>) {
  const candidates = await db
    .select({ id: trainingSessions.id, garminId: trainingSessions.garminActivityId, distanceM: trainingSessions.distanceM, metrics: trainingSessions.metrics })
    .from(trainingSessions)
    .leftJoin(routes, eq(routes.sessionId, trainingSessions.id))
    .where(and(eq(trainingSessions.userId, userId), isNotNull(trainingSessions.garminActivityId), isNull(routes.sessionId), gt(trainingSessions.distanceM, 0)))
    .orderBy(desc(trainingSessions.date))
    .limit(40);
  let fetched = 0;
  for (const c of candidates) {
    const type = String((c.metrics as { garmin_type?: string })?.garmin_type ?? "");
    if (NO_GPS.test(type)) {
      await db.insert(routes).values({ sessionId: c.id, userId, points: [] }).onConflictDoNothing();
      continue;
    }
    if (fetched >= ROUTES_PER_SYNC) break;
    fetched++;
    try {
      const r = await bridge.route(tokens(), c.garminId!);
      await saveTokens(r.tokens);
      await db.insert(routes).values({ sessionId: c.id, userId, points: r.points }).onConflictDoNothing();
    } catch (err) {
      if (err instanceof GarminBridgeError && err.code === "auth") throw err;
      // Anything else: try again on a later sync.
    }
  }
}
