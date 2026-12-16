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
    expect(by("Squat 140").progress).toMatchObject({ latest: { value: 116.7 }, status: "on_track" });
    const run = by("Run 30 km a week").progress;
    expect(run.weekly).toBe(true);
    expect(run.points.reduce((a: number, p: { value: number }) => a + p.value, 0)).toBe(18);
    expect(by("Feel good")).toMatchObject({ horizon: "long_term", progress: null });

    const c = await buildContext(db, userId);
    expect(c.system.facts).toContain("Squat 140; target e1rm \"back squat\" 140 kg (higher is better)");
    expect(c.system.facts).toMatch(/Feel good \(long-term\); not measurable yet/);
  });

  it("adds, edits and deletes events from the dashboard", async () => {
    const [season] = await db.insert(seasons).values({ userId, name: "S", startsOn: today, endsOn: addDays(today, 200) }).returning();
    expect((await app.inject({ method: "POST", url: "/api/events", payload: { name: "X", date: today } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/events", headers: { cookie }, payload: { name: "X", date: "soon" } })).statusCode).toBe(400);
    const add = await app.inject({ method: "POST", url: "/api/events", headers: { cookie }, payload: { name: "Stockholm Marathon", date: addDays(today, 100), priority: "A", sport: "running", format: "42.2 km", target: "under 3:30" } });
    const id = add.json().id;
    const [row] = await db.select().from(events).where(eq(events.id, id));
    expect(row).toMatchObject({ seasonId: season!.id, priority: "A", status: "planned" });

    const put = await app.inject({ method: "PUT", url: `/api/events/${id}`, headers: { cookie }, payload: { name: "Stockholm Marathon", date: addDays(today, 300), priority: "A", target: null } });
    expect(put.statusCode).toBe(200);
    const [moved] = await db.select().from(events).where(eq(events.id, id));
    expect(moved).toMatchObject({ seasonId: null, target: null, sport: "running" }); // outside the season now

    const dash = (await app.inject({ url: "/api/dashboard/goals", headers: { cookie } })).json();
    expect(dash.events[0]).toMatchObject({ name: "Stockholm Marathon", daysTo: 300 });
    const tiles = (await app.inject({ url: "/api/today", headers: { cookie } })).json();
    expect(tiles.goals).toMatchObject({ nextEvent: { name: "Stockholm Marathon", daysTo: 300 }, measured: 4 });

    expect((await app.inject({ method: "DELETE", url: `/api/events/${id}`, headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: `/api/events/${id}`, headers: { cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: "/api/events/not-a-uuid", headers: { cookie } })).statusCode).toBe(404);
  });
});
