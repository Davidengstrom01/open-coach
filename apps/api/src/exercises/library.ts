import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { appConfig, exercises, exerciseTargets, plans, strengthSets, trainingSessions, type Db } from "@open-coach/db";
import { recordWrite } from "../coach/audit.js";
import { e1rm } from "../dashboards/routes.js";

type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Exercise = typeof exercises.$inferSelect;
export type Target = typeof exerciseTargets.$inferSelect;

/** Lower-case, singular, no brackets: "Calf raises (slow)" → "calf raise", "Pull-ups" → "pull-up". */
export function exKey(name: string) {
  const words = name.toLowerCase().replace(/\(.*?\)/g, " ").replace(/[^\p{L}\p{N}\- ]+/gu, " ").split(/\s+/).filter(Boolean);
  const last = words.at(-1);
  if (last && last.length > 3 && last.endsWith("s") && !last.endsWith("ss")) words[words.length - 1] = last.slice(0, -1);
  return words.join(" ");
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Garmin and others put the equipment first ("barbell back squat"); the library usually doesn't. */
const EQUIPMENT = /^(barbell|dumbbell|kettlebell|cable|machine|smith machine|ez bar|trap bar) /;

export async function findExercise(db: DbOrTx, userId: string, name: string): Promise<Exercise | null> {
  const k = exKey(name);
  if (!k) return null;
  for (const key of k.match(EQUIPMENT) ? [k, k.replace(EQUIPMENT, "")] : [k]) {
    const [e] = await db
      .select()
      .from(exercises)
      .where(and(eq(exercises.userId, userId), sql`(${exercises.key} = ${key} or ${key} = any(${exercises.aliases}))`))
      .limit(1);
    if (e) return e;
  }
  return null;
}

/** The library entry for a logged exercise name, created quietly the first time it's logged. */
export async function findOrCreate(db: DbOrTx, userId: string, name: string, category = "strength"): Promise<Exercise> {
  const found = await findExercise(db, userId, name);
  if (found) return found;
  const [row] = await db
    .insert(exercises)
    .values({ userId, name: cap(name.trim().replace(/\s+/g, " ")), key: exKey(name), category })
    .onConflictDoNothing()
    .returning();
  return row ?? (await findExercise(db, userId, name))!;
}

export async function currentTargets(db: DbOrTx, exerciseIds: string[]) {
  if (!exerciseIds.length) return new Map<string, Target>();
  const rows = await db.select().from(exerciseTargets).where(inArray(exerciseTargets.exerciseId, exerciseIds)).orderBy(desc(exerciseTargets.createdAt));
  const out = new Map<string, Target>();
  for (const r of rows) if (!out.has(r.exerciseId)) out.set(r.exerciseId, r);
  return out;
}

const mmss = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : `${s} s`);

/** "4 × 6–8 at 100 kg · rest 2:30" */
export function targetText(t: Pick<Target, "sets" | "repsMin" | "repsMax" | "weightKg" | "durationS" | "distanceM" | "load" | "restS">) {
  const reps = t.repsMin != null ? (t.repsMax != null && t.repsMax !== t.repsMin ? `${t.repsMin}–${t.repsMax}` : `${t.repsMin}`) : t.repsMax != null ? `${t.repsMax}` : null;
  const amount = reps ?? (t.durationS != null ? mmss(t.durationS) : t.distanceM != null ? `${t.distanceM} m` : null);
  const head = t.sets && amount ? `${t.sets} × ${amount}` : (amount ?? (t.sets ? `${t.sets} sets` : ""));
  // "per leg" and "per hand" read after the weight; everything else is what the sets are done "at".
  const per = t.load && /^per /.test(t.load) ? t.load : null;
  const load = [t.weightKg != null ? `${t.weightKg} kg` : null, per ? null : t.load].filter(Boolean).join(", ");
  return [head + (load ? ` at ${load}` : "") + (per ? ` ${per}` : ""), t.restS ? `rest ${mmss(t.restS)}` : null].filter(Boolean).join(" · ");
}

/** "+2.5 kg when every set reaches 8" */
export function nextStepText(t: Target) {
  if (t.stepKg && t.weightKg != null && t.repsMax != null) return `+${t.stepKg} kg when ${t.sets ? `all ${t.sets} sets reach` : "every set reaches"} ${t.repsMax} reps`;
  return t.progression ?? null;
}

/**
 * After a session is logged: for each exercise whose target was met (every required set at the
 * target weight or more, at the top of the rep range), raise the weight by its step and start the
 * range from the bottom again. Each raise is its own write, so it gets its own receipt and Undo.
 */
export async function applyProgression(db: Db, userId: string, sets: { exerciseId: string | null; reps: number | null; weightKg: number | null; isWarmup?: boolean }[], date: string) {
  const ids = [...new Set(sets.map((s) => s.exerciseId).filter((x): x is string => !!x))];
  const targets = await currentTargets(db, ids);
  const raised: { receipt: string; auditId: string; exercise: string; from: number; to: number }[] = [];
  for (const id of ids) {
    const t = targets.get(id);
    if (!t || !t.stepKg || t.weightKg == null || t.repsMax == null) continue;
    const met = sets.filter((s) => s.exerciseId === id && !s.isWarmup && (s.weightKg ?? 0) >= t.weightKg! && (s.reps ?? 0) >= t.repsMax!).length;
    if (met < (t.sets ?? 1)) continue;
    const [ex] = await db.select().from(exercises).where(eq(exercises.id, id));
    const to = Math.round((t.weightKg + t.stepKg) * 100) / 100;
    const { id: _old, createdAt: _c, ...rest } = t;
    const [row] = await db
      .insert(exerciseTargets)
      .values({ ...rest, weightKg: to, repsMin: t.repsMin, reason: `Hit ${t.sets ?? met} × ${t.repsMax} at ${t.weightKg} kg on ${date}`, setBy: "auto" })
      .returning();
    const auditId = await recordWrite(db, { userId, tool: "progression", table: "exercise_targets", action: "create", before: null, after: row! });
    raised.push({ receipt: `${ex!.name} → ${to} kg next time · hit ${t.sets ?? met} × ${t.repsMax} at ${t.weightKg} kg`, auditId, exercise: ex!.name, from: t.weightKg, to });
  }
  return raised;
}

/** One exercise's history: sessions with their work sets, best set, estimated 1RM by date. */
export async function exerciseHistory(db: Db, userId: string, exerciseId: string) {
  const rows = await db
    .select({ date: trainingSessions.date, sessionId: trainingSessions.id, title: trainingSessions.title, reps: strengthSets.reps, kg: strengthSets.weightKg, warm: strengthSets.isWarmup, idx: strengthSets.setIndex })
    .from(strengthSets)
    .innerJoin(trainingSessions, eq(strengthSets.sessionId, trainingSessions.id))
    .where(and(eq(strengthSets.userId, userId), eq(strengthSets.exerciseId, exerciseId)))
    .orderBy(desc(trainingSessions.date), asc(strengthSets.setIndex));
  const sessions = new Map<string, { date: string; title: string | null; sets: { reps: number | null; kg: number | null }[]; best1rm: number | null; volume: number }>();
  for (const r of rows) {
    if (r.warm) continue;
    const s = sessions.get(r.sessionId) ?? { date: r.date, title: r.title, sets: [], best1rm: null, volume: 0 };
    s.sets.push({ reps: r.reps, kg: r.kg });
    s.volume += (r.reps ?? 0) * (r.kg ?? 0);
    const v = e1rm(r.kg ?? 0, r.reps ?? 0);
    if (v != null && v > (s.best1rm ?? 0)) s.best1rm = v;
    sessions.set(r.sessionId, s);
  }
  const list = [...sessions.values()];
  const heaviest = rows.filter((r) => !r.warm && r.kg).sort((a, b) => (b.kg! - a.kg!) || ((b.reps ?? 0) - (a.reps ?? 0)))[0];
  const mostReps = rows.filter((r) => !r.warm && r.reps).sort((a, b) => b.reps! - a.reps!)[0];
  return {
    sessions: list,
    e1rm: list.filter((s) => s.best1rm != null).map((s) => ({ date: s.date, value: s.best1rm! })).reverse(),
    best: heaviest ? { kg: heaviest.kg, reps: heaviest.reps, date: heaviest.date } : mostReps ? { kg: null, reps: mostReps.reps, date: mostReps.date } : null,
  };
}

// ---------- First fill: from logged sets and the plan's strength days ----------

/** "Back squat 4x5", "Pull-ups 4x6-8 (add weight once >10 reps)", "Copenhagen plank 3x20s", "Bulgarian split squat 3x8/leg" */
export function parsePrescriptions(text: string) {
  const out: { name: string; sets: number; repsMin: number | null; repsMax: number | null; durationS: number | null; load: string | null; progression: string | null }[] = [];
  const first = text.split(/(?<=[.!?])\s+(?=[A-Z])|\.\s*$/)[0] ?? "";
  for (const part of first.split(/,(?![^(]*\))/)) {
    const m = part.trim().match(/^([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9' -]*?)\s+(\d{1,2})\s*[x×]\s*(\d{1,3})(?:\s*-\s*(\d{1,3}))?\s*(s|sec|min)?(\/leg|\/side|\/arm)?\s*(?:\((.*?)\))?/i);
    if (!m) continue;
    const [, name, sets, a, b, unit, per, note] = m;
    const timed = !!unit;
    const n = Number(a), hi = b ? Number(b) : null;
    out.push({
      name: name!.trim(),
      sets: Number(sets),
      repsMin: timed ? null : n,
      repsMax: timed ? null : (hi ?? n),
      durationS: timed ? (unit!.startsWith("min") ? n * 60 : n) : null,
      load: per ? per.slice(1).replace("leg", "per leg").replace("side", "per side").replace("arm", "per arm") : null,
      progression: note ?? null,
    });
  }
  return out;
}

const STRENGTH_DAY = /strength|gym|lift|lower|upper|full body/i;
/** Moves done with bodyweight unless a weight is given. */
export const BODYWEIGHT = /pull-?up|chin-?up|push-?up|plank|\bdips?\b|sit-?up|crunch|burpee|hollow|dead bug|bird dog|copenhagen|hanging|l-sit|pistol/i;

export async function seedLibrary(db: Db, userId: string) {
  const flag = `exercise_library_seeded:${userId}`;
  const [done] = await db.select().from(appConfig).where(eq(appConfig.key, flag));
  if (done) return 0;
  let created = 0;

  // 1. Everything ever logged, linked to its library entry.
  const logged = await db.select({ name: strengthSets.exercise }).from(strengthSets).where(and(eq(strengthSets.userId, userId), isNull(strengthSets.exerciseId))).groupBy(strengthSets.exercise);
  for (const { name } of logged) {
    const ex = await findOrCreate(db, userId, name);
    await db.update(strengthSets).set({ exerciseId: ex.id }).where(and(eq(strengthSets.userId, userId), eq(strengthSets.exercise, name)));
  }

  // 2. The plan's strength days: sets and reps as the prescription.
  const prescribed = new Map<string, ReturnType<typeof parsePrescriptions>[number]>();
  const [plan] = await db.select().from(plans).where(eq(plans.userId, userId)).orderBy(desc(plans.createdAt)).limit(1);
  const week = ((plan?.template as { week?: { focus?: string; session?: string }[] } | null)?.week ?? []).filter((d) => STRENGTH_DAY.test(`${d.focus} ${d.session}`));
  for (const d of week) for (const p of parsePrescriptions(d.session ?? "")) if (!prescribed.has(exKey(p.name))) prescribed.set(exKey(p.name), p);
  for (const p of prescribed.values()) await findOrCreate(db, userId, p.name);

  // 3. A starting target for each: the plan's sets and reps, the weight from the last session.
  const all = await db.select().from(exercises).where(eq(exercises.userId, userId));
  const have = await currentTargets(db, all.map((e) => e.id));
  for (const ex of all) {
    if (have.has(ex.id)) continue;
    const p = prescribed.get(ex.key);
    const last = (await exerciseHistory(db, userId, ex.id)).sessions[0];
    const top = last ? Math.max(0, ...last.sets.map((s) => s.kg ?? 0)) : 0;
    const atTop = last?.sets.filter((s) => (s.kg ?? 0) === top) ?? [];
    if (!p && !last) continue;
    const lastReps = Math.min(...atTop.map((s) => s.reps ?? 0));
    // Already met the plan's target last time: start from the next step, not the weight already beaten.
    const metPlan = !!p && top > 0 && p.repsMax != null && atTop.length >= p.sets && lastReps >= p.repsMax;
    const weight = top > 0 ? (metPlan ? top + 2.5 : top) : null;
    const reason = [
      p && "sets and reps from your weekly plan",
      last && `${p ? "weight" : "target"} from your last session (${atTop.length} × ${lastReps}${top ? ` at ${top} kg` : ""}, ${last.date})${metPlan ? ", which hit the target, so +2.5 kg" : ""}`,
    ].filter(Boolean).join("; ");
    await db.insert(exerciseTargets).values({
      userId,
      exerciseId: ex.id,
      sets: p?.sets ?? atTop.length,
      repsMin: p ? p.repsMin : Math.min(...atTop.map((s) => s.reps ?? 0)) || null,
      repsMax: p ? p.repsMax : Math.min(...atTop.map((s) => s.reps ?? 0)) || null,
      durationS: p?.durationS ?? null,
      weightKg: weight,
      load: p?.load ?? (!weight && BODYWEIGHT.test(ex.name) ? "bodyweight" : null),
      stepKg: weight ? 2.5 : null,
      progression: p?.progression ?? null,
      reason: reason.charAt(0).toUpperCase() + reason.slice(1),
      setBy: "seed",
    });
    created++;
  }
  await db.insert(appConfig).values({ key: flag, value: new Date().toISOString() }).onConflictDoNothing();
  return created;
}
