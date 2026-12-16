import { and, eq } from "drizzle-orm";
import { garminAccounts, plannedSessions, type Db } from "@open-coach/db";
import type { Encryptor } from "../lib/crypto.js";
import { GarminBridgeError, type GarminBridge, type WorkoutSpec } from "./bridge.js";

/** What a planned session keeps about its watch workout, in details.watch. */
export interface WatchState {
  spec: WorkoutSpec;
  warnings: string[];
  estimated_s: number;
  status: "ready" | "sent";
  workout_id?: string;
  sent_at?: string;
}

export const watchOf = (details: unknown): WatchState | null => ((details as { watch?: WatchState } | null)?.watch ?? null);

async function session(db: Db, userId: string, id: string) {
  const [p] = await db.select().from(plannedSessions).where(and(eq(plannedSessions.id, id), eq(plannedSessions.userId, userId)));
  if (!p) throw new GarminBridgeError("no_such_session");
  return p;
}

async function tokensFor(db: Db, enc: Encryptor, userId: string) {
  const [a] = await db.select().from(garminAccounts).where(eq(garminAccounts.userId, userId));
  if (!a) throw new GarminBridgeError("not_connected");
  return enc.decrypt(a.tokensEnc);
}

async function saveTokens(db: Db, enc: Encryptor, userId: string, old: string, next: string) {
  if (next && next !== old) await db.update(garminAccounts).set({ tokensEnc: enc.encrypt(next) }).where(eq(garminAccounts.userId, userId));
}

/** Check the workout builds (exercise names, targets) and keep it on the planned session, ready to send. */
export async function prepareWatchWorkout(d: { db: Db; bridge: GarminBridge }, userId: string, plannedSessionId: string, spec: WorkoutSpec) {
  const p = await session(d.db, userId, plannedSessionId);
  const preview = await d.bridge.previewWorkout(spec);
  const watch: WatchState = { spec, warnings: preview.warnings, estimated_s: preview.estimated_s, status: "ready" };
  await d.db.update(plannedSessions).set({ details: { ...(p.details as object), watch } }).where(eq(plannedSessions.id, p.id));
  return { session: p, watch };
}

/** Upload to Garmin and schedule it on the session's day; replaces a copy sent earlier. */
export async function sendWatchWorkout(d: { db: Db; enc: Encryptor; bridge: GarminBridge }, userId: string, plannedSessionId: string) {
  const p = await session(d.db, userId, plannedSessionId);
  const w = watchOf(p.details);
  if (!w) throw new GarminBridgeError("not_prepared");
  let tokens = await tokensFor(d.db, d.enc, userId);
  if (w.workout_id) {
    const r = await d.bridge.deleteWorkout(tokens, w.workout_id).catch(() => null);
    if (r) {
      await saveTokens(d.db, d.enc, userId, tokens, r.tokens);
      tokens = r.tokens || tokens;
    }
  }
  const r = await d.bridge.sendWorkout(tokens, w.spec, p.date);
  await saveTokens(d.db, d.enc, userId, tokens, r.tokens);
  const watch: WatchState = { ...w, status: "sent", workout_id: r.workout_id, warnings: r.warnings, sent_at: new Date().toISOString() };
  await d.db.update(plannedSessions).set({ garminWorkoutId: r.workout_id, details: { ...(p.details as object), watch } }).where(eq(plannedSessions.id, p.id));
  return { session: p, watch };
}

/** Delete it from Garmin (and so from the watch); keeps it prepared so it can be sent again. */
export async function removeWatchWorkout(d: { db: Db; enc: Encryptor; bridge: GarminBridge }, userId: string, plannedSessionId: string) {
  const p = await session(d.db, userId, plannedSessionId);
  const w = watchOf(p.details);
  if (!w?.workout_id) return { session: p, watch: w };
  const tokens = await tokensFor(d.db, d.enc, userId);
  const r = await d.bridge.deleteWorkout(tokens, w.workout_id);
  await saveTokens(d.db, d.enc, userId, tokens, r.tokens);
  const watch: WatchState = { spec: w.spec, warnings: w.warnings, estimated_s: w.estimated_s, status: "ready" };
  await d.db.update(plannedSessions).set({ garminWorkoutId: null, details: { ...(p.details as object), watch } }).where(eq(plannedSessions.id, p.id));
  return { session: p, watch };
}
