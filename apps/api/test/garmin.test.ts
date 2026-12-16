import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { createDb, garminAccounts, healthDays, messages, plannedSessions, runMigrations, strengthSets, trainingSessions, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { localDate } from "../src/coach/time.js";
import { GarminBridgeError, type RoutePoint, type GarminActivity, type GarminBridge, type GarminDay } from "../src/garmin/bridge.js";
import { runGarminSync, sportOf } from "../src/garmin/sync.js";
import { runTool } from "../src/coach/tools.js";
import { buildContext } from "../src/coach/context.js";
import { Encryptor } from "../src/lib/crypto.js";

describe("Garmin sport names", () => {
  it("maps activity types onto the app's sports", () => {
    expect(sportOf("lap_swimming")).toBe("swimming");
    expect(sportOf("open_water_swimming")).toBe("swimming");
    expect(sportOf("treadmill_running")).toBe("running");
    expect(sportOf("strength_training")).toBe("strength");
    expect(sportOf("cross_country_skiing_ws")).toBe("skiing");
    expect(sportOf("indoor_cycling")).toBe("cycling");
    expect(sportOf("hiit")).toBe("conditioning");
    expect(sportOf("yoga")).toBe("mobility");
    expect(sportOf("padel")).toBe("padel");
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Garmin connect and sync (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = "";
  let userId = "";
  let today = "";
  const enc = new Encryptor(Buffer.alloc(32, 6).toString("base64"));
  let tokenGen = 1;
  let failAuth = false;
  let dayData: GarminDay[] = [];
  let acts: GarminActivity[] = [];
  const bridge: GarminBridge = {
    login: async (email, password) => (password === "right" ? { mfa: true, state: { cookies: "x" } } : Promise.reject(new GarminBridgeError("auth", 401))),
    loginMfa: async (_s, code) => (code === "123456" ? { tokens: `{"t":${tokenGen}}`, name: "David" } : Promise.reject(new GarminBridgeError("auth", 401))),
    days: async (tokens) => {
      if (failAuth) throw new GarminBridgeError("auth", 401);
      return { days: dayData, tokens: `{"t":${++tokenGen}}` };
    },
    activities: async () => ({ activities: acts, tokens: `{"t":${tokenGen}}` }),
    route: async (_t, id) => {
      routeCalls.push(id);
      return { points: id === "333" ? fakeRoute() : [], tokens: `{"t":${tokenGen}}` };
    },
    previewWorkout: async (spec) => {
      if (spec.steps.some((x) => x.exercise === "zzz")) throw new GarminBridgeError("unknown_exercise", 400);
      return { warnings: spec.steps.some((x) => x.exercise === "copenhagen plank") ? ["copenhagen plank → Side Plank"] : [], estimated_s: 2520 };
    },
    sendWorkout: async (_t, spec, date) => {
      sentLog.push(`send ${spec.name} ${date}`);
      return { workout_id: `w${sentLog.length}`, scheduled_id: "s1", warnings: [], estimated_s: 2520, tokens: `{"t":${tokenGen}}` };
    },
    deleteWorkout: async (_t, id) => {
      sentLog.push(`delete ${id}`);
      return { deleted: true, tokens: `{"t":${tokenGen}}` };
    },
  };
  const sentLog: string[] = [];
  const routeCalls: string[] = [];
  /** 3 km due north at 5:00/km, climbing 30 m in the first km, with a 60 s stop at 1.5 km. */
  const fakeRoute = (): RoutePoint[] => {
    const pts: RoutePoint[] = [];
    let t = 0;
    for (let d = 0; d <= 3000; d += 10) {
      if (d === 1510) {
        t += 60; // stood still
        pts.push([59.3 + 1500 / 111_195, 18.0, 30, 1500, t, 120, 0]);
      }
      t = d === 0 ? 0 : t + 3;
      pts.push([59.3 + d / 111_195, 18.0, Math.min(30, d * 0.03), d, t, 150, 0]);
    }
    return pts;
  };

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    app = await buildApp({ db, enc, garmin: bridge, cookieSecure: false, logger: false });
    const t = await createPairingToken(db, "setup");
    const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token: t.token, displayName: "Me" } });
    cookie = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
    const [u] = await db.update(users).set({ timezone: "Europe/Stockholm" }).returning();
    userId = u!.id;
    today = localDate("Europe/Stockholm");
    // logged by hand before Garmin was connected
    await db.insert(trainingSessions).values({ userId, date: today, sport: "strength", title: "Leg day", durationS: 4000, source: "chat" });
    await db.insert(healthDays).values({ userId, date: today, weightKg: 83, raw: { notes: "my note" } });
    await db.insert(plannedSessions).values({ userId, date: today, sport: "swimming", title: "TEST – 400 m" });
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  const post = (path: string, payload?: object) => app.inject({ method: "POST", url: path, headers: { cookie }, payload });

  it("refuses a wrong password, then connects with a two-step code", async () => {
    expect((await post("/api/garmin/login", { email: "d@example.com", password: "wrong" })).json()).toEqual({ error: "garmin_auth" });
    expect((await post("/api/garmin/login", { email: "d@example.com", password: "right" })).json()).toEqual({ mfa: true });
    expect((await post("/api/garmin/mfa", { code: "000000" })).statusCode).toBe(401);
    const ok = await post("/api/garmin/mfa", { code: "123456" });
    expect(ok.json()).toEqual({ connected: true, name: "David" });
    const [a] = await db.select().from(garminAccounts);
    expect(a!.tokensEnc).not.toContain('"t"'); // stored encrypted
    await new Promise((r) => setTimeout(r, 50)); // the background first sync
  });

  it("merges recovery data into the day without losing what was logged by hand", async () => {
    dayData = [{ date: today, sleep_s: 14340, sleep_score: 23, hrv_ms: 46, resting_hr: 54, readiness: 20, readiness_note: "Time to recharge", deep_min: 41 }];
    acts = [];
    const r = await runGarminSync(userId);
    expect(r.days).toBe(1);
    const [h] = await db.select().from(healthDays);
    expect(h).toMatchObject({ hrvMs: 46, restingHr: 54, readiness: 20, sleepS: 14340, weightKg: 83 });
    expect(h!.raw).toMatchObject({ notes: "my note", readiness_note: "Time to recharge", deep_min: 41, source: "garmin" });
    expect(enc.decrypt((await db.select().from(garminAccounts))[0]!.tokensEnc)).toMatch(/"t":\d+/); // refreshed tokens saved
  });

  it("adds new workouts, matches ones logged by hand, marks the planned session done, never twice", async () => {
    acts = [
      { id: "111", start_local: `${today} 07:10:00`, name: "Pool Swim", type: "lap_swimming", duration_s: 2400, distance_m: 2000, avg_hr: 140, training_load: 60 },
      { id: "222", start_local: `${today} 17:00:00`, name: "Strength", type: "strength_training", duration_s: 4065, avg_hr: 123, training_load: 47.4, sets: [{ exercise: "BARBELL_BACK_SQUAT", reps: 8, weight_kg: 100 }] },
    ];
    const r = await runGarminSync(userId);
    expect(r.newSessions.map((s) => s.title)).toEqual(["TEST – 400 m"]);
    expect(r.matched).toBe(1);
    const all = await db.select().from(trainingSessions).orderBy(asc(trainingSessions.startedAt));
    expect(all).toHaveLength(2);
    const swim = all.find((s) => s.sport === "swimming")!;
    expect(swim).toMatchObject({ source: "garmin", garminActivityId: "111", distanceM: 2000 });
    expect(swim.startedAt!.toISOString()).toBe(`${today}T06:10:00.000Z`); // 07:10 Stockholm time
    const legs = all.find((s) => s.sport === "strength")!;
    expect(legs).toMatchObject({ title: "Leg day", garminActivityId: "222", avgHr: 123 });
    expect(await db.select().from(strengthSets)).toHaveLength(0); // hand-logged session keeps its own sets
    expect((await db.select().from(plannedSessions))[0]!.status).toBe("done");
    const receipts = await db.select().from(messages).where(eq(messages.toolName, "garmin_sync"));
    expect(receipts.map((m) => m.receipt)).toEqual([`From Garmin · TEST – 400 m · ${today}`]);

    const again = await runGarminSync(userId);
    expect(again.newSessions).toEqual([]);
    expect(await db.select().from(trainingSessions)).toHaveLength(2);
  });

  it("fetches GPS routes for outdoor workouts once, and serves them trimmed with splits", async () => {
    acts = [...acts, { id: "333", start_local: `${today} 18:30:00`, name: "Solna Running", type: "running", duration_s: 960, distance_m: 3000, avg_hr: 150 }];
    await runGarminSync(userId);
    expect(routeCalls).toEqual(["333"]); // the pool swim is skipped without asking Garmin
    await runGarminSync(userId);
    expect(routeCalls).toEqual(["333"]); // never fetched twice

    const [run] = await db.select().from(trainingSessions).where(eq(trainingSessions.garminActivityId, "333"));
    const training = (await app.inject({ url: "/api/dashboard/training", headers: { cookie } })).json();
    expect(training.recent.find((r: { id: string }) => r.id === run!.id).hasRoute).toBe(true);

    const s = (await app.inject({ url: `/api/sessions/${run!.id}`, headers: { cookie } })).json();
    expect(s.route.hiddenM).toBe(200);
    expect(s.route.line[0][0]).toBeCloseTo(59.3 + 200 / 111_195, 5); // first 200 m hidden
    expect(s.route.line.at(-1)[0]).toBeCloseTo(59.3 + 2800 / 111_195, 5);
    expect(s.route.ascent).toBe(30);
    expect(s.route.splits.map((x: { seconds: number }) => x.seconds)).toEqual([300, 300, 300]); // the stop is left out
    expect(s.route.splits[0]).toMatchObject({ km: 1, avgHr: 150, ascent: 30 });

    expect((await app.inject({ method: "PUT", url: "/api/settings/route-privacy", headers: { cookie }, payload: { meters: 0 } })).json()).toEqual({ meters: 0 });
    const full = (await app.inject({ url: `/api/sessions/${run!.id}`, headers: { cookie } })).json();
    expect(full.route.line[0][0]).toBeCloseTo(59.3, 5);
    expect((await app.inject({ method: "PUT", url: "/api/settings/route-privacy", headers: { cookie }, payload: { meters: 1500 } })).statusCode).toBe(400);
    await app.inject({ method: "PUT", url: "/api/settings/route-privacy", headers: { cookie }, payload: { meters: 500 } });
    expect((await app.inject({ url: `/api/sessions/${run!.id}`, headers: { cookie } })).json().route.tooShortToShow).toBe(false);

    expect((await app.inject({ url: `/api/sessions/${run!.id}` })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/sessions/nope", headers: { cookie } })).statusCode).toBe(404);
  });

  it("shows status and asks for a new login when Garmin rejects the tokens", async () => {
    let s = (await app.inject({ url: "/api/garmin/status", headers: { cookie } })).json();
    expect(s).toMatchObject({ connected: true, name: "David", lastError: null });
    expect(s.lastSyncSummary).toMatch(/days/);
    failAuth = true;
    expect((await post("/api/garmin/sync")).json()).toEqual({ error: "garmin_auth" });
    s = (await app.inject({ url: "/api/garmin/status", headers: { cookie } })).json();
    expect(s.lastError).toBe("auth");
    failAuth = false;
  });

  it("prepares a workout for the watch, and only sends it on the user's tap", async () => {
    const [p] = await db.insert(plannedSessions).values({ userId, date: today, sport: "running", title: "Intervals 6x3 min" }).returning();
    const ctx = (await buildContext(db, userId)).tool;
    const spec = {
      planned_session_id: p!.id,
      name: "Intervals 6x3 min",
      sport: "running",
      steps: [{ kind: "warmup", time_s: 600 }, { repeat: 6, steps: [{ kind: "interval", time_s: 180, pace_per_km: ["4:40", "4:50"] }, { kind: "recovery", time_s: 90 }] }, { kind: "cooldown", time_s: 300 }],
    };
    const out = await runTool(ctx, "prepare_watch_workout", spec);
    expect(out.receipt).toBe(`Ready for your watch · Intervals 6x3 min · ${today} · ~42 min`);
    expect(sentLog).toEqual([]); // nothing sent yet
    await db.insert(messages).values({ userId, role: "tool", kind: "receipt", toolName: "prepare_watch_workout", receipt: out.receipt, content: JSON.stringify(out.result) });

    let chat = (await app.inject({ url: "/api/chat/messages", headers: { cookie } })).json().messages;
    expect(chat.at(-1).action).toEqual({ type: "send_workout", plannedSessionId: p!.id, sent: false });

    const send = await post(`/api/garmin/workouts/${p!.id}/send`, {});
    expect(send.json()).toMatchObject({ sent: true, workoutId: "w1" });
    expect(sentLog).toEqual([`send Intervals 6x3 min ${today}`]);
    chat = (await app.inject({ url: "/api/chat/messages", headers: { cookie } })).json().messages;
    expect(chat.find((m: { action?: { sent: boolean } }) => m.action)!.action.sent).toBe(true);
    expect(chat.at(-1).text).toBe(`Sent to your watch · Intervals 6x3 min · ${today}`);
    expect((await db.select().from(plannedSessions).where(eq(plannedSessions.id, p!.id)))[0]!.garminWorkoutId).toBe("w1");

    // sending again replaces the copy on Garmin rather than adding a second one
    await post(`/api/garmin/workouts/${p!.id}/send`, {});
    expect(sentLog.slice(1)).toEqual(["delete w1", `send Intervals 6x3 min ${today}`]);

    await app.inject({ method: "DELETE", url: `/api/garmin/workouts/${p!.id}`, headers: { cookie } });
    expect(sentLog.at(-1)).toBe("delete w3");
    const d = (await app.inject({ url: "/api/dashboard/training", headers: { cookie } })).json();
    expect(d.upcoming.find((u: { id: string }) => u.id === p!.id).watch).toMatchObject({ status: "ready", minutes: 42 });
  });

  it("reports renamed and unknown exercises", async () => {
    const [p] = await db.insert(plannedSessions).values({ userId, date: today, sport: "strength", title: "Upper" }).returning();
    const ctx = (await buildContext(db, userId)).tool;
    const ok = await runTool(ctx, "prepare_watch_workout", { planned_session_id: p!.id, name: "Upper", sport: "strength", steps: [{ exercise: "copenhagen plank", sets: 3, time_s: 20 }] });
    expect((ok.result as { renamed_exercises: string[] }).renamed_exercises).toEqual(["copenhagen plank → Side Plank"]);
    const bad = await runTool(ctx, "prepare_watch_workout", { planned_session_id: p!.id, name: "Upper", sport: "strength", steps: [{ exercise: "zzz", sets: 3, reps: 5 }] });
    expect(bad.isError).toBe(true);
  });

  it("disconnects", async () => {
    await app.inject({ method: "DELETE", url: "/api/garmin", headers: { cookie } });
    expect((await app.inject({ url: "/api/garmin/status", headers: { cookie } })).json()).toEqual({ connected: false, mfaPending: false });
    const ctx = (await buildContext(db, userId)).tool;
    const [p] = await db.select().from(plannedSessions);
    const out = await runTool(ctx, "prepare_watch_workout", { planned_session_id: p!.id, name: "X", sport: "running", steps: [{ time_s: 60 }] });
    expect((out.result as { error: string }).error).toMatch(/isn't connected/);
  });
});
