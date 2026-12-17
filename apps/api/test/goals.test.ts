import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createDb, events, goals, healthDays, runMigrations, seasons, strengthSets, tests, trainingSessions, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { buildContext } from "../src/coach/context.js";
import { addDays, localDate } from "../src/coach/time.js";
import { runTool } from "../src/coach/tools.js";
import { goalProgress, readTarget, sameTest } from "../src/goals/progress.js";
import { Encryptor } from "../src/lib/crypto.js";

describe("goal targets", () => {
  const base = { id: "g", userId: "u", title: "t", sport: null, deadline: null, metrics: [], tests: [], status: "active" as const, horizon: "season", seasonId: null, createdAt: new Date("2026-12-01"), updatedAt: new Date() };
  it("reads new and older target shapes", () => {
    expect(readTarget({ ...base, target: { source: "test", name: "5 km TT", value: 1320, unit: "s", direction: "down" } })).toMatchObject({ source: "test", value: 1320 });
    expect(readTarget({ ...base, target: { metric: "weight_kg", direction: "down", start: { date: "2026-12-14", weight_kg: 83 } } })).toEqual({ source: "weight", unit: "kg", direction: "down", value: undefined, baseline: 83, baseline_date: "2026-12-14" });
    expect(readTarget({ ...base, target: null })).toBeNull();
    expect(readTarget({ ...base, target: { something: 1 } })).toBeNull();
  });
  it("matches test names by their leading words", () => {
    expect(sameTest("400 m swim TT", "400 m swim time trial (m:ss)")).toBe(true);
    expect(sameTest("Squat 5RM", "Squat 5RM (kg)")).toBe(true);
    expect(sameTest("Bench 5RM", "Squat 5RM")).toBe(false);
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("goals dashboard (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = "";
  let userId = "";
  let today = "";

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    app = await buildApp({ db, enc: new Encryptor(Buffer.alloc(32, 8).toString("base64")), cookieSecure: false, logger: false });
    const t = await createPairingToken(db, "setup");
    const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token: t.token, displayName: "Me" } });
    cookie = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
    const [u] = await db.select().from(users);
    userId = u!.id;
    today = localDate(u!.timezone);
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  it("tracks a timed test against a deadline", async () => {
    const start = addDays(today, -30);
    const out = await runTool({ db, userId, tz: "Europe/Stockholm", today }, "set_goal", {
      title: "5 km under 22:00", deadline: addDays(today, 30), target: { source: "test", name: "5 km time trial", value: 1320, unit: "s", direction: "down" },
    });
    expect(out.receipt).toMatch(/^Goal saved · 5 km under 22:00/);
    await db.insert(tests).values([
      { userId, date: start, name: "5 km time trial", value: 1440, unit: "s" },
      { userId, date: addDays(today, -2), name: "5 km TT", value: 1390, unit: "s" }, // other spelling: different leading words
      { userId, date: addDays(today, -1), name: "5 km time trial (treadmill)", value: 1380, unit: "s" },
    ]);
    const [g] = await db.select().from(goals).where(eq(goals.title, "5 km under 22:00"));
    const p = (await goalProgress(db, userId, g!, today))!;
    expect(p.points.map((x) => x.value)).toEqual([1440, 1380]);
    expect(p.fraction).toBe(0.5); // 60 of 120 s
    expect(p.expectedFraction).toBe(0.5); // halfway from first test to deadline
    expect(p.status).toBe("on_track");
  });

  it("refuses a test target without a name", async () => {
    const out = await runTool({ db, userId, tz: "Europe/Stockholm", today }, "set_goal", { title: "x", target: { source: "test", value: 1, unit: "s", direction: "down" } });
    expect((out.result as { error: string }).error).toMatch(/test's name/);
  });

  it("tracks weight, estimated 1RM and weekly volume", async () => {
    await db.insert(healthDays).values([
      { userId, date: addDays(today, -20), weightKg: 83 },
      { userId, date: addDays(today, -1), weightKg: 81.2 },
    ]);
    const [s] = await db.insert(trainingSessions).values({ userId, date: addDays(today, -3), sport: "strength", title: "Legs" }).returning();
    await db.insert(strengthSets).values([
      { userId, sessionId: s!.id, exercise: "Back squat", setIndex: 0, reps: 5, weightKg: 100 },
      { userId, sessionId: s!.id, exercise: "Back squat", setIndex: 1, reps: 5, weightKg: 60, isWarmup: true },
    ]);
    await db.insert(trainingSessions).values([
      { userId, date: addDays(today, -7), sport: "running", distanceM: 10000 },
      { userId, date: addDays(today, -8), sport: "running", distanceM: 8000 },
    ]);
    await db.insert(goals).values([
      { userId, title: "Lean out", target: { metric: "weight_kg", direction: "down", value: 78, start: { date: addDays(today, -20), weight_kg: 83 } } },
      { userId, title: "Squat 140", target: { source: "e1rm", name: "back squat", value: 140, unit: "kg", direction: "up" } },
      { userId, title: "Run 30 km a week", target: { source: "weekly_km", name: "running", value: 30, unit: "km", direction: "up" } },
      { userId, title: "Feel good", horizon: "long_term" },
    ]);
    const body = (await app.inject({ url: "/api/dashboard/goals", headers: { cookie } })).json();
    const by = (t: string) => body.goals.find((g: { title: string }) => g.title === t);
    expect(by("Lean out").progress).toMatchObject({ latest: { value: 81.2 }, baseline: { value: 83 }, fraction: 0.36, status: "on_track" });
    expect(by("Squat 140").progress).toMatchObject({ latest: { value: 116.7 }, status: "measuring" }); // one session: no trend yet
    const run = by("Run 30 km a week").progress;
    expect(run.weekly).toBe(true);
    expect(run.points.reduce((a: number, p: { value: number }) => a + p.value, 0)).toBe(18);
    expect(by("Feel good")).toMatchObject({ horizon: "long_term", progress: null });

    const c = await buildContext(db, userId);
    expect(c.system.facts).toContain("Squat 140; target e1rm \"back squat\" 140 kg (higher is better)");
    expect(c.system.facts).toMatch(/Feel good \(long-term\); not measurable yet/);
  });

  it("shows events the coach saved, on the dashboard and the Goals tile", async () => {
    const [season] = await db.insert(seasons).values({ userId, name: "S", startsOn: today, endsOn: addDays(today, 200) }).returning();
    const ctx = { db, userId, tz: "Europe/Stockholm", today };
    await runTool(ctx, "set_event", { name: "Stockholm Marathon", date: addDays(today, 100), priority: "A", sport: "running", format: "42.2 km", target: "under 3:30" });
    const [row] = await db.select().from(events);
    expect(row).toMatchObject({ seasonId: season!.id, priority: "A", status: "planned" });
    const dash = (await app.inject({ url: "/api/dashboard/goals", headers: { cookie } })).json();
    expect(dash.events[0]).toMatchObject({ name: "Stockholm Marathon", daysTo: 100, target: "under 3:30" });
    const tiles = (await app.inject({ url: "/api/today", headers: { cookie } })).json();
    expect(tiles.goals).toMatchObject({ nextEvent: { name: "Stockholm Marathon", daysTo: 100 }, measured: 4 });
  });

  it("ties a goal to its race and breaks it into sub-goals", async () => {
    const ctx = { db, userId, tz: "Europe/Stockholm", today };
    const ev = await runTool(ctx, "set_event", { name: "Ötillö Utö", date: addDays(today, 150), priority: "A", sport: "swimrun", format: "38 km" });
    const eventId = (ev.result as { id: string }).id;
    const main = await runTool(ctx, "set_goal", { title: "Ötillö Utö under 2 h", sport: "swimrun", event_id: eventId });
    expect(main.receipt).toBe(`Goal saved · Ötillö Utö under 2 h · for Ötillö Utö · by ${addDays(today, 150)}`); // the race date is the deadline
    const mainId = (main.result as { id: string }).id;
    expect((await db.select().from(events).where(eq(events.id, eventId)))[0]!.goalId).toBe(mainId);

    const swim = await runTool(ctx, "set_goal", { title: "400 m swim under 6:00", parent_goal_id: mainId, deadline: addDays(today, 120), target: { source: "test", name: "400 m swim", value: 360, unit: "s", direction: "down" } });
    expect(swim.receipt).toMatch(/^Sub-goal saved · 400 m swim under 6:00/);
    const ow = await runTool(ctx, "set_goal", { title: "Open-water practice", parent_goal_id: mainId, event_id: eventId }); // a model may pass the race along
    expect(ow.receipt).toBe(`Sub-goal saved · Open-water practice · by ${addDays(today, 150)}`); // the main goal's deadline
    expect((await db.select().from(events).where(eq(events.id, eventId)))[0]!.goalId).toBe(mainId); // the race stays with the main goal
    await db.insert(tests).values([
      { userId, date: addDays(today, -10), name: "400 m swim", value: 400, unit: "s" },
      { userId, date: addDays(today, -1), name: "400 m swim", value: 380, unit: "s" },
    ]);

    // One level deep, both ways.
    const swimId = (swim.result as { id: string }).id;
    expect((await runTool(ctx, "set_goal", { title: "Kick sets", parent_goal_id: swimId })).result).toMatchObject({ error: expect.stringMatching(/one level/) });
    const other = await runTool(ctx, "set_goal", { title: "Some other goal" });
    expect((await runTool(ctx, "set_goal", { goal_id: mainId, parent_goal_id: (other.result as { id: string }).id })).result).toMatchObject({ error: expect.stringMatching(/sub-goals of its own/) });

    const dash = (await app.inject({ url: "/api/dashboard/goals", headers: { cookie } })).json();
    const m = dash.goals.find((g: { id: string }) => g.id === mainId);
    expect(m).toMatchObject({ parentId: null, event: { name: "Ötillö Utö", daysTo: 150, priority: "A" }, subSummary: { total: 2, measured: 1, achieved: 0, onTrack: 1 } });
    expect(m.subSummary.fraction).toBe(0.5); // 400 → 380 of the way to 360
    expect(dash.goals.find((g: { id: string }) => g.id === swimId).parentId).toBe(mainId);

    const c = await buildContext(db, userId);
    expect(c.system.facts).toMatch(/- \[[0-9a-f-]+\] Ötillö Utö under 2 h \(for Ötillö Utö on [0-9-]+\)/);
    expect(c.system.facts).toContain("      sub-goals: 0 of 2 achieved, 1 achieved or on track, 0 behind, 50% of the way overall");
    expect(c.system.facts).toMatch(/\n {6}- \[[0-9a-f-]+\] 400 m swim under 6:00/);
  });

  it("links a new main goal to the race on its deadline even when the coach forgets to", async () => {
    const ctx = { db, userId, tz: "Europe/Stockholm", today };
    await runTool(ctx, "set_event", { name: "Vansbrosimningen", date: addDays(today, 200), priority: "B" });
    const g = await runTool(ctx, "set_goal", { title: "Vansbro under 1:10", deadline: addDays(today, 200) });
    const [e] = await db.select().from(events).where(eq(events.name, "Vansbrosimningen"));
    expect(e!.goalId).toBe((g.result as { id: string }).id);
    expect(g.receipt).toContain("for Vansbrosimningen");
  });

  it("plans training from the goals: priorities, a goal per session, and what a week leaves out", async () => {
    const { trainingPriorities } = await import("../src/goals/priorities.js");
    const ctx = { db, userId, tz: "Europe/Stockholm", today };
    const p = await trainingPriorities(db, userId, today);
    const titles = p.goals.map((g) => g.title);
    // Goals with sub-goals train through them; behind first, untrained ones are flagged.
    expect(titles).not.toContain("Ötillö Utö under 2 h");
    expect(titles).toContain("400 m swim under 6:00");
    expect(p.goals.findIndex((g) => g.status === "behind")).toBeLessThanOrEqual(0);
    const swim = p.goals.find((g) => g.title === "400 m swim under 6:00")!;
    expect(swim).toMatchObject({ partOf: "Ötillö Utö under 2 h", lastTrained: null });

    const monday = (() => { const d = new Date(`${today}T12:00:00Z`); return addDays(today, 7 - ((d.getUTCDay() + 6) % 7)); })();
    const week = await runTool(ctx, "plan_week", { week_start: monday, sessions: [
      { date: monday, sport: "swimming", title: "Threshold swim 8×100", description: "8×100 at 400 m pace", goal_id: swim.id },
      { date: addDays(monday, 2), sport: "running", title: "Easy run", description: "40 min easy" },
    ] });
    const r = week.result as { goals_without_a_session: string[]; sessions_without_a_goal: string[] };
    expect(r.goals_without_a_session).not.toContain("400 m swim under 6:00 (measuring)");
    expect(r.goals_without_a_session.some((x) => x.startsWith("Open-water practice"))).toBe(true);
    expect(r.sessions_without_a_goal).toEqual([`${addDays(monday, 2)} Easy run`]);

    expect((await runTool(ctx, "add_planned_session", { date: monday, sport: "running", title: "x", description: "y", goal_id: "00000000-0000-0000-0000-000000000000" })).result).toMatchObject({ error: "No such goal." });

    const c = await buildContext(db, userId);
    expect(c.system.facts).toContain("Training priorities (worked out by the app");
    expect(c.system.facts).toMatch(/\d+\. \[[0-9a-f-]+\] 400 m swim under 6:00 \(for: Ötillö Utö under 2 h\)/);
    expect(c.system.rules).toContain("Training serves the goals");

    const training = (await app.inject({ url: "/api/dashboard/training", headers: { cookie } })).json();
    expect(training.upcoming.find((u: { title: string }) => u.title === "Threshold swim 8×100").goal).toBe("400 m swim under 6:00");
  });
});

describe("goal status needs enough data", () => {
  it("judges weekly amounts week by week and waits for a trend otherwise", async () => {
    const { goalProgress } = await import("../src/goals/progress.js");
    const fake = (rows: unknown[]) => ({ select: () => ({ from: () => ({ where: () => ({ orderBy: async () => rows }) }) }) }) as never;
    const base = { id: "g", userId: "u", sport: null, metrics: [], tests: [], status: "active" as const, horizon: "season", seasonId: null, parentId: null, createdAt: new Date("2026-12-01"), updatedAt: new Date() };
    const one = await goalProgress(fake([{ goalId: null, name: "400 m swim", date: "2026-12-10", value: 380 }]), "u", { ...base, title: "x", deadline: null, target: { source: "test", name: "400 m swim", value: 360, unit: "s", direction: "down" } }, "2026-12-17");
    expect(one!.status).toBe("measuring");
    const weekly = await goalProgress(fake([]), "u", { ...base, title: "y", deadline: "2027-04-01", target: { source: "weekly_minutes", value: 360, unit: "min", direction: "up" } }, "2026-12-17");
    expect(weekly!.status).toBe("behind");
  });
});