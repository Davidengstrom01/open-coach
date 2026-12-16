import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createDb, goals, healthDays, meals, messages, nutritionTargets, plannedSessions, plans, runMigrations, strengthSets, tests, trainingSessions, users, waterLogs, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { addDays, localDate } from "../src/coach/time.js";
import { e1rm, weekStart } from "../src/dashboards/routes.js";
import { Encryptor } from "../src/lib/crypto.js";

describe("dashboard maths", () => {
  it("finds the Monday of a week", () => {
    expect(weekStart("2026-12-16")).toBe("2026-12-14"); // Wed
    expect(weekStart("2026-12-14")).toBe("2026-12-14"); // Mon
    expect(weekStart("2026-12-20")).toBe("2026-12-14"); // Sun
  });
  it("estimates 1RM only for 1-10 reps", () => {
    expect(e1rm(100, 1)).toBe(100);
    expect(e1rm(100, 8)).toBe(126.7);
    expect(e1rm(100, 12)).toBeNull();
    expect(e1rm(0, 5)).toBeNull();
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("dashboard endpoints (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = "";
  let today = "";

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    app = await buildApp({ db, enc: new Encryptor(Buffer.alloc(32, 4).toString("base64")), cookieSecure: false, logger: false });
    const t = await createPairingToken(db, "setup");
    const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token: t.token, displayName: "Me" } });
    cookie = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
    const [u] = await db.select().from(users);
    today = localDate(u!.timezone);
    const userId = u!.id;

    const [s1] = await db.insert(trainingSessions).values({ userId, date: addDays(today, -14), sport: "strength", title: "Legs", durationS: 3600 }).returning();
    const [s2] = await db.insert(trainingSessions).values({ userId, date: today, sport: "strength", title: "Legs", durationS: 3000, trainingLoad: 47.4 }).returning();
    await db.insert(trainingSessions).values({ userId, date: today, sport: "swimming", title: "Pool", durationS: 1800, distanceM: 2000, trainingLoad: 60 });
    const [g] = await db.insert(goals).values({ userId, title: "Swim endurance & speed", tests: ["400 m swim time trial (m:ss)"] }).returning();
    await db.insert(goals).values({ userId, title: "Build strength", tests: ["Squat 5RM (kg)"] });
    await db.insert(tests).values([
      { userId, date: addDays(today, -1), name: "400 m swim TT", value: 372, unit: "s" },
      { userId, date: today, name: "400 m swim TT", value: 365, unit: "s" },
      { userId, goalId: g!.id, date: today, name: "Kick 100 m", value: 110, unit: "s" },
    ]);
    await db.insert(trainingSessions).values({ userId, date: today, sport: "yoga", durationS: 1200 });
    await db.insert(strengthSets).values([
      { userId, sessionId: s1!.id, exercise: "back squat", setIndex: 0, reps: 8, weightKg: 95 },
      { userId, sessionId: s2!.id, exercise: "back squat", setIndex: 0, reps: 8, weightKg: 100 },
      { userId, sessionId: s2!.id, exercise: "back squat", setIndex: 1, reps: 8, weightKg: 100 },
      { userId, sessionId: s2!.id, exercise: "calf raise", setIndex: 2, reps: 15, weightKg: null },
    ]);
    const [p] = await db.insert(plans).values({ userId, name: "Week", startsOn: today }).returning();
    await db.insert(plannedSessions).values({ userId, planId: p!.id, date: addDays(today, 1), sport: "swimming", title: "Swim test", details: { description: "400 m TT" } });
    await db.insert(nutritionTargets).values({ userId, validFrom: addDays(today, -30), kcal: 2700, proteinG: 170, waterMl: 3000 });
    await db.insert(meals).values({ userId, eatenAt: new Date(), date: today, name: "lunch", description: "beef and sweet potato", kcal: 650, proteinG: 42, carbsG: 55, fatG: 27 });
    await db.insert(healthDays).values([
      { userId, date: addDays(today, -1), hrvMs: 82, restingHr: 52, sleepS: 22500, weightKg: 83 },
      { userId, date: today, hrvMs: 46, restingHr: 54, sleepS: 14340, raw: { readiness_note: "Poor – time to recharge", hrv_baseline_low: 65, hrv_baseline_high: 117 } },
    ]);
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  const get = (area: string) => app.inject({ url: `/api/dashboard/${area}`, headers: { cookie } }).then((r) => r.json());

  it("training: this week, upcoming, weekly minutes by sport", async () => {
    const d = await get("training");
    expect(d.week.sessions).toBe(3);
    expect(d.week.minutes).toBe(100);
    expect(d.upcoming[0]).toMatchObject({ title: "Swim test", details: "400 m TT" });
    expect(d.weeks).toHaveLength(8);
    expect(d.weeks.at(-1).bySport).toEqual({ strength: 50, swimming: 30, yoga: 20 });
    expect(d.recent[0].date).toBe(today);
  });

  it("strength: e1RM, best set, 4-week change and last session", async () => {
    const d = await get("strength");
    const squat = d.lifts.find((l: { exercise: string }) => l.exercise === "back squat");
    expect(squat.e1rm).toBe(126.7);
    expect(squat.best).toMatchObject({ weightKg: 100, reps: 8 });
    expect(squat.history).toHaveLength(2);
    expect(d.lastSession.exercises.map((e: { exercise: string }) => e.exercise)).toEqual(["back squat", "calf raise"]);
  });

  it("diet: today's totals against targets, 14 days of history", async () => {
    const d = await get("diet");
    expect(d.targets.kcal).toBe(2700);
    expect(d.totals).toMatchObject({ kcal: 650, proteinG: 42 });
    expect(d.days).toHaveLength(14);
    expect(d.days.at(-1)).toMatchObject({ kcal: 650, logged: true });
    expect(d.days[0].logged).toBe(false);
  });

  it("health: series, latest, 7-day averages and today's note", async () => {
    const d = await get("health");
    expect(d.series.hrv.map((p: { value: number }) => p.value)).toEqual([82, 46]);
    expect(d.latest.restingHr.value).toBe(54);
    expect(d.avg7.hrv).toBe(64);
    expect(d.latest.weightKg.value).toBe(83);
    expect(d.readinessNote).toBe("Poor – time to recharge");
  });

  it("goals with their test results, and load and distance per week", async () => {
    const d = await get("training");
    const swim = d.goals.find((x: { title: string }) => x.title.startsWith("Swim"));
    expect(swim.results.map((r: { name: string }) => r.name).sort()).toEqual(["400 m swim TT", "Kick 100 m"]);
    const tt = swim.results.find((r: { name: string }) => r.name === "400 m swim TT");
    expect(tt).toMatchObject({ count: 2, first: { value: 372 }, latest: { value: 365 } });
    expect(d.goals.find((x: { title: string }) => x.title === "Build strength").results).toEqual([]);
    expect(d.loadWeeks.at(-1)).toEqual({ start: weekStart(today), load: 107, km: 2 });
  });

  it("strength volume per week", async () => {
    const d = await get("strength");
    expect(d.volume).toHaveLength(8);
    expect(d.volume.at(-1)).toMatchObject({ kg: 1600, sets: 3 });
  });

  it("diet: usual meals, and meals of an earlier day", async () => {
    const d = await get("diet");
    expect(d.usual[0]).toMatchObject({ description: "beef and sweet potato", kcal: 650 }); // recent, everyday size
    const y = (await app.inject({ url: `/api/dashboard/diet?date=${addDays(today, -1)}`, headers: { cookie } })).json();
    expect(y.date).toBe(addDays(today, -1));
    expect(y.meals).toEqual([]);
    expect(y.totals.kcal).toBe(0);
  });

  it("health: Garmin's normal HRV range", async () => {
    expect((await get("health")).hrvBaseline).toEqual({ low: 65, high: 117 });
  });

  it("quick log: water, a usual meal and weight, each once, with receipts and undo", async () => {
    const q = (body: object) => app.inject({ method: "POST", url: "/api/quicklog", headers: { cookie }, payload: body }).then((r) => r.json());
    const w = await q({ clientId: "tap-0001", kind: "water", ml: 250 });
    expect(w.receipt).toBe("Logged water · 250 ml");
    expect(await q({ clientId: "tap-0001", kind: "water", ml: 250 })).toEqual({ duplicate: true });
    expect((await db.select().from(waterLogs)).map((x) => x.ml)).toEqual([250]);

    const yesterdayNoon = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    await q({ clientId: "tap-0002", kind: "water", ml: 500, at: yesterdayNoon }); // tapped offline yesterday
    expect((await db.select().from(waterLogs)).find((x) => x.ml === 500)!.date).toBe(addDays(today, -1)); // the day it was drunk

    const usual = (await get("diet")).usual[0];
    const m = await q({ clientId: "tap-0003", kind: "meal", mealId: usual.mealId });
    expect(m.receipt).toMatch(/^Logged lunch · 650 kcal/);
    const k = await q({ clientId: "tap-0004", kind: "weight", kg: 82.6 });
    expect(k.receipt).toBe("Logged · 82.6 kg");
    const receipts = await db.select().from(messages).where(eq(messages.toolName, "quicklog"));
    expect(receipts).toHaveLength(4);
    await app.inject({ method: "POST", url: "/api/chat/undo", headers: { cookie }, payload: { auditId: k.auditId } });
    expect((await db.select().from(healthDays).where(eq(healthDays.date, today)))[0]!.weightKg).toBeNull();
  });

  it("needs sign-in", async () => {
    expect((await app.inject({ url: "/api/dashboard/health" })).statusCode).toBe(401);
  });
});
