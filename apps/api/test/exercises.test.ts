import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { desc, eq, sql } from "drizzle-orm";
import { aiProviders, createDb, exercises, exerciseTargets, messages, plans, runMigrations, strengthSets, trainingSessions, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { undoWrite } from "../src/coach/audit.js";
import { buildContext } from "../src/coach/context.js";
import type { RunTurn } from "../src/coach/llm.js";
import { runTool, type ToolContext } from "../src/coach/tools.js";
import { exKey, parsePrescriptions, seedLibrary, targetText } from "../src/exercises/library.js";
import { Encryptor } from "../src/lib/crypto.js";

describe("exercise names and prescriptions", () => {
  it("matches names in their simple singular form", () => {
    expect(exKey("Calf raises")).toBe("calf raise");
    expect(exKey("Pull-ups (weighted)")).toBe("pull-up");
    expect(exKey("Face pulls")).toBe("face pull");
    expect(exKey("Press")).toBe("press");
  });
  it("reads sets and reps from the plan's session text", () => {
    expect(parsePrescriptions("Back squat 4x5, Romanian deadlift 3x8, Bulgarian split squat 3x8/leg, calf raises 3x15, Copenhagen plank 3x20s. Then 15 min easy treadmill (zone 2, 1% incline).")).toEqual([
      { name: "Back squat", sets: 4, repsMin: 5, repsMax: 5, durationS: null, load: null, progression: null },
      { name: "Romanian deadlift", sets: 3, repsMin: 8, repsMax: 8, durationS: null, load: null, progression: null },
      { name: "Bulgarian split squat", sets: 3, repsMin: 8, repsMax: 8, durationS: null, load: "per leg", progression: null },
      { name: "calf raises", sets: 3, repsMin: 15, repsMax: 15, durationS: null, load: null, progression: null },
      { name: "Copenhagen plank", sets: 3, repsMin: null, repsMax: null, durationS: 20, load: null, progression: null },
    ]);
    expect(parsePrescriptions("Pull-ups 4x6-8 (add weight once >10 reps), bench press 4x5. Then treadmill 6x3 min at 5 km pace.")[0]).toEqual({
      name: "Pull-ups", sets: 4, repsMin: 6, repsMax: 8, durationS: null, load: null, progression: "add weight once >10 reps",
    });
  });
  it("writes targets the way a coach would", () => {
    const base = { sets: 4, repsMin: 6, repsMax: 8, weightKg: 100, durationS: null, distanceM: null, load: null, restS: 150 };
    expect(targetText(base)).toBe("4 × 6–8 at 100 kg · rest 2:30");
    expect(targetText({ ...base, repsMin: null, repsMax: null, weightKg: null, durationS: 45, load: "bodyweight", restS: null })).toBe("4 × 45 s at bodyweight");
    expect(targetText({ ...base, repsMin: 8, repsMax: 8, weightKg: 22.5, load: "per leg", restS: null })).toBe("4 × 8 at 22.5 kg per leg");
    expect(targetText({ ...base, repsMin: 8, repsMax: 8, weightKg: null, load: "per leg", restS: null })).toBe("4 × 8 per leg");
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("exercise library (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let ctx: ToolContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = "";
  const enc = new Encryptor(Buffer.alloc(32, 9).toString("base64"));

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    let script: [string, unknown][] = [];
    const fake: RunTurn = async (_c, _x, _t, exec) => {
      for (const [n, input] of script) await exec(n, input);
      return { text: "Nice session.", inputTokens: 1, outputTokens: 1 };
    };
    app = await buildApp({ db, enc, cookieSecure: false, logger: false, runTurn: fake });
    (globalThis as { setScript?: (s: [string, unknown][]) => void }).setScript = (s) => (script = s);
    const t = await createPairingToken(db, "setup");
    const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token: t.token, displayName: "Me" } });
    cookie = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
    const [u] = await db.select().from(users);
    ctx = { db, userId: u!.id, tz: "Europe/Stockholm", today: "2026-12-17" };
    await db.insert(aiProviders).values({ userId: ctx.userId, kind: "anthropic", label: "Claude", model: "claude-haiku-5-5", apiKeyEnc: enc.encrypt("sk"), isDefault: true });
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  it("fills itself once from logged sets and the plan's strength days", async () => {
    const u = ctx.userId;
    const [s] = await db.insert(trainingSessions).values({ userId: u, date: "2026-12-14", sport: "strength", title: "Legs" }).returning();
    await db.insert(strengthSets).values([
      { userId: u, sessionId: s!.id, exercise: "back squat", setIndex: 0, reps: 8, weightKg: 60, isWarmup: true },
      ...[1, 2, 3].map((i) => ({ userId: u, sessionId: s!.id, exercise: "back squat", setIndex: i, reps: 8, weightKg: 100 })),
      ...[4, 5, 6].map((i) => ({ userId: u, sessionId: s!.id, exercise: "calf raise", setIndex: i, reps: 15, weightKg: null })),
    ]);
    await db.insert(plans).values({ userId: u, name: "Week", startsOn: "2026-12-14", template: { week: [
      { day: "Mon", focus: "Lower strength + easy run", session: "Back squat 4x5, calf raises 3x15, Copenhagen plank 3x20s. Then 15 min easy treadmill." },
      { day: "Tue", focus: "Swim – threshold", session: "400 easy, 8x100 at threshold. ~3 km." },
    ] } });
    expect(await seedLibrary(db, u)).toBe(3);
    expect(await seedLibrary(db, u)).toBe(0); // once
    const ex = await db.select().from(exercises).orderBy(exercises.name);
    expect(ex.map((e) => e.name)).toEqual(["Back squat", "Calf raise", "Copenhagen plank"]); // the swim day adds nothing
    expect((await db.select().from(strengthSets)).every((x) => x.exerciseId)).toBe(true);
    const list = (await app.inject({ url: "/api/exercises", headers: { cookie } })).json();
    expect(list.find((e: { name: string }) => e.name === "Back squat")).toMatchObject({ target: "4 × 5 at 100 kg", next: "+2.5 kg when all 4 sets reach 5 reps", lastDone: "2026-12-14", sessions: 1 });
    expect(list.find((e: { name: string }) => e.name === "Copenhagen plank").target).toBe("3 × 20 s at bodyweight");
    expect(list.find((e: { name: string }) => e.name === "Calf raise").target).toBe("3 × 15"); // no weight yet, but not a bodyweight move
  });

  it("raises the weight on its own when every set reaches the target, with its own Undo", async () => {
    (globalThis as unknown as { setScript: (s: [string, unknown][]) => void }).setScript([
      ["log_training", { sport: "strength", title: "Legs", sets: [
        { exercise: "Back squat", reps: 5, weight_kg: 60, warmup: true },
        ...Array.from({ length: 4 }, () => ({ exercise: "back squats", reps: 5, weight_kg: 100 })),
        { exercise: "Goblet squat", reps: 10, weight_kg: 24 },
      ] }],
    ]);
    const res = await app.inject({ method: "POST", url: "/api/chat", headers: { cookie }, payload: { text: "Legs done: squat 4x5 at 100" } });
    expect(res.statusCode).toBe(200);
    const receipts = (await db.select().from(messages).where(eq(messages.kind, "receipt"))).map((m) => m.receipt);
    expect(receipts).toContain("Back squat → 102.5 kg next time · hit 4 × 5 at 100 kg");
    expect((await db.select().from(exercises)).map((e) => e.name)).toContain("Goblet squat"); // new names join the library
    const [sq] = await db.select().from(exercises).where(eq(exercises.key, "back squat"));
    const [cur] = await db.select().from(exerciseTargets).where(eq(exerciseTargets.exerciseId, sq!.id)).orderBy(desc(exerciseTargets.createdAt)).limit(1);
    expect(cur).toMatchObject({ weightKg: 102.5, sets: 4, repsMax: 5, setBy: "auto" });

    const [m] = await db.select().from(messages).where(eq(messages.receipt, "Back squat → 102.5 kg next time · hit 4 × 5 at 100 kg"));
    expect(await undoWrite(db, ctx.userId, m!.toolCallId!)).toBe(true);
    const [back] = await db.select().from(exerciseTargets).where(eq(exerciseTargets.exerciseId, sq!.id)).orderBy(desc(exerciseTargets.createdAt)).limit(1);
    expect(back!.weightKg).toBe(100);
  });

  it("does not raise after missed reps", async () => {
    const out = await runTool(ctx, "log_training", { sport: "strength", sets: [
      { exercise: "Back squat", reps: 5, weight_kg: 100 }, { exercise: "Back squat", reps: 5, weight_kg: 100 },
      { exercise: "Back squat", reps: 4, weight_kg: 100 }, { exercise: "Back squat", reps: 5, weight_kg: 100 },
    ] });
    expect(out.extra).toEqual([]);
  });

  it("lets the coach add exercises with cues and targets, and see them in context", async () => {
    const a = await runTool(ctx, "save_exercise", { name: "Romanian deadlift", aliases: ["RDL"], category: "strength", equipment: "barbell", focus: "hamstrings, glutes", cues: "Hinge at the hips\nBar close to the legs" });
    expect(a.receipt).toBe("Exercise added · Romanian deadlift");
    const t = await runTool(ctx, "set_exercise_target", { exercise: "rdl", sets: 3, reps_min: 8, reps_max: 10, weight_kg: 70, rest_s: 120, step_kg: 2.5, reason: "new exercise, start light" });
    expect(t.receipt).toBe("Target · Romanian deadlift · 3 × 8–10 at 70 kg · rest 2:00"); // found by its alias
    const g = await runTool(ctx, "get_exercise", { name: "Romanian deadlifts" });
    expect(g.result).toMatchObject({ name: "Romanian deadlift", target: { text: "3 × 8–10 at 70 kg · rest 2:00", reason: "new exercise, start light" } });
    expect((await runTool(ctx, "set_exercise_target", { exercise: "rdl", reps_min: 10, reps_max: 8, reason: "x" })).result).toMatchObject({ error: expect.stringMatching(/reps_min/) });
    const c = await buildContext(db, ctx.userId);
    expect(c.system.facts).toContain("  - Romanian deadlift: 3 × 8–10 at 70 kg · rest 2:00 (next: +2.5 kg when all 3 sets reach 10 reps)");
  });

  it("shows an exercise page and takes the user's own target", async () => {
    const [sq] = await db.select().from(exercises).where(eq(exercises.key, "back squat"));
    const page = (await app.inject({ url: `/api/exercises/${sq!.id}`, headers: { cookie } })).json();
    expect(page.target.text).toBe("4 × 5 at 100 kg");
    expect(page.best).toMatchObject({ kg: 100, reps: 8, date: "2026-12-14" });
    expect(page.e1rm.at(-1).value).toBe(116.7);
    expect(page.targetHistory).toEqual([]); // the automatic raise was undone above
    const put = await app.inject({ method: "PUT", url: `/api/exercises/${sq!.id}/target`, headers: { cookie }, payload: { sets: 5, repsMin: 3, repsMax: 5, weightKg: 105, restS: 180, stepKg: 2.5 } });
    expect(put.json()).toEqual({ text: "5 × 3–5 at 105 kg · rest 3:00", next: "+2.5 kg when all 5 sets reach 5 reps" });
    const after = (await app.inject({ url: `/api/exercises/${sq!.id}`, headers: { cookie } })).json();
    expect(after.target).toMatchObject({ setBy: "user", reason: "Changed by you" });
    expect(after.targetHistory.map((h: { setBy: string }) => h.setBy)).toEqual(["seed"]);
    expect((await app.inject({ method: "PUT", url: `/api/exercises/${sq!.id}/target`, headers: { cookie }, payload: { sets: 5, repsMin: 6, repsMax: 5, weightKg: 1, restS: null, stepKg: null } })).statusCode).toBe(400);
    expect((await app.inject({ url: "/api/exercises/nope", headers: { cookie } })).statusCode).toBe(404);
  });
});
