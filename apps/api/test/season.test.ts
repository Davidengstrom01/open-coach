import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { aiProviders, createDb, healthDays, meals, messages, plannedSessions, reminders, runMigrations, seasonPhases, strengthSets, trainingSessions, users, type Db } from "@open-coach/db";
import { undoWrite } from "../src/coach/audit.js";
import { buildContext } from "../src/coach/context.js";
import type { RunTurn } from "../src/coach/llm.js";
import { daysBetween, seasonOverview } from "../src/coach/season.js";
import { runTool, type ToolContext } from "../src/coach/tools.js";
import { weekSummary } from "../src/coach/week.js";
import { Encryptor } from "../src/lib/crypto.js";
import { Pusher } from "../src/push/push.js";
import { ensureWeeklyReview, runDueReminders } from "../src/scheduler/jobs.js";

const url = process.env.TEST_DATABASE_URL;
// The test's clock is frozen on this Wednesday, so the season maths doesn't drift as real days pass.
const TODAY = "2026-12-16";
const sinceStart = daysBetween("2026-11-01", TODAY);
const toRace = daysBetween(TODAY, "2027-09-06");

describe("season maths", () => {
  it("counts days between dates", () => {
    expect(daysBetween("2026-12-16", "2026-12-16")).toBe(0);
    expect(daysBetween("2026-12-16", "2027-01-15")).toBe(30);
    expect(daysBetween("2027-03-27", "2027-03-29")).toBe(2); // across daylight saving
  });
});

describe.skipIf(!url)("seasons, events and the weekly review (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let ctx: ToolContext;
  let seasonId = "";

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(`${TODAY}T10:00:00Z`));
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    const [u] = await db.insert(users).values({ displayName: "Me", timezone: "Europe/Stockholm" }).returning();
    ctx = { db, userId: u!.id, tz: "Europe/Stockholm", today: TODAY };
  });
  afterAll(async () => {
    vi.useRealTimers();
    await db?.pool.end();
  });

  it("plans a season for any sport, with phases that can't overlap", async () => {
    const s = await runTool(ctx, "set_season", { name: "2027 swimrun season", sport: "swimrun", starts_on: "2026-11-01", ends_on: "2027-09-30", focus: "Ö till ö in September" });
    expect(s.receipt).toBe("Season planned · 2027 swimrun season · 2026-11-01–2027-09-30");
    seasonId = (s.result as { id: string }).id;

    const bad = await runTool(ctx, "set_season_phases", { season_id: seasonId, phases: [
      { name: "Base", starts_on: "2026-11-01", ends_on: "2027-02-28" },
      { name: "Build", starts_on: "2027-02-01", ends_on: "2027-05-31" },
    ] });
    expect((bad.result as { error: string }).error).toMatch(/overlaps/);

    const phases = [
      { name: "Base", kind: "base", starts_on: "2026-11-01", ends_on: "2027-02-28", focus: "aerobic volume, technique", weekly_hours: 8 },
      { name: "Build", kind: "build", starts_on: "2027-03-01", ends_on: "2027-06-30", focus: "race-specific swimrun", weekly_hours: 10 },
      { name: "Peak + taper", kind: "taper", starts_on: "2027-07-01", ends_on: "2027-09-05" },
      { name: "Race", kind: "competition", starts_on: "2027-09-06", ends_on: "2027-09-06" },
      { name: "Recovery", kind: "recovery", starts_on: "2027-09-07", ends_on: "2027-09-30" },
    ];
    const ok = await runTool(ctx, "set_season_phases", { season_id: seasonId, phases });
    expect(ok.receipt).toBe("Season phases set · 2027 swimrun season · Base → Build → Peak + taper → Race → Recovery");

    // Replacing the phases is one Undo.
    const again = await runTool(ctx, "set_season_phases", { season_id: seasonId, phases: [{ name: "Everything", starts_on: "2026-11-01", ends_on: "2027-09-30" }] });
    expect(await db.select().from(seasonPhases)).toHaveLength(1);
    expect(await undoWrite(db, ctx.userId, again.auditId!)).toBe(true);
    expect(await db.select().from(seasonPhases)).toHaveLength(5);
  });

  it("saves events, links them to the season and records results", async () => {
    const a = await runTool(ctx, "set_event", { name: "Ö till ö", date: "2027-09-06", sport: "swimrun", priority: "A", format: "75 km", target: "finish under 11 h" });
    expect(a.receipt).toBe("Event saved · Ö till ö · 2027-09-06 · priority A");
    await runTool(ctx, "set_event", { name: "Club test 400 m", date: "2026-12-10", sport: "swimming", priority: "C" });
    const o = await seasonOverview(db, ctx.userId, TODAY);
    expect(o.upcoming[0]).toMatchObject({ name: "Ö till ö", seasonId, daysTo: toRace });
    expect(o.nextA?.name).toBe("Ö till ö");
    expect(o.phase).toMatchObject({ name: "Base", week: Math.floor(sinceStart / 7) + 1, weeks: 18 });
    expect(o.recent.map((e) => e.name)).toEqual(["Club test 400 m"]);

    const id = o.recent[0]!.id;
    const r = await runTool(ctx, "set_event", { event_id: id, result: "6:05", status: "done" });
    expect(r.receipt).toBe("Result saved · Club test 400 m · 6:05");
  });

  it("keeps long-term goals apart and updates goals in place", async () => {
    const g = await runTool(ctx, "set_goal", { title: "Finish a full Ironman", horizon: "long_term", deadline: "2029-08-31" });
    expect(g.receipt).toBe("Long-term goal saved · Finish a full Ironman · by 2029-08-31");
    const id = (g.result as { id: string }).id;
    const u = await runTool(ctx, "set_goal", { goal_id: id, deadline: "2028-08-31" });
    expect(u.receipt).toBe("Goal updated · Finish a full Ironman · by 2028-08-31");
    expect((await seasonOverview(db, ctx.userId, TODAY)).longTermGoals.map((x) => x.title)).toEqual(["Finish a full Ironman"]);
  });

  it("gives the coach the long-term picture in its context", async () => {
    const c = await buildContext(db, ctx.userId);
    expect(c.system.facts).toContain(`Season: 2027 swimrun season 2026-11-01–2027-09-30 (day ${sinceStart + 1} of 334)`);
    expect(c.system.facts).toContain(`Current phase: Base (base), week ${Math.floor(sinceStart / 7) + 1} of 18`);
    expect(c.system.facts).toContain(`2027-09-06 Ö till ö (A, swimrun, in ${toRace} days) target finish under 11 h`);
    expect(c.system.facts).toContain("Long-term goals: Finish a full Ironman (by 2028-08-31)");
    expect(c.system.rules).toContain("set_season_phases");
  });

  it("sums up a week against the plan and last week", async () => {
    const u = ctx.userId;
    await db.insert(plannedSessions).values([
      { userId: u, date: "2026-12-14", sport: "swimming", title: "Swim", status: "done" },
      { userId: u, date: "2026-12-15", sport: "strength", title: "Legs" },
      { userId: u, date: "2026-12-17", sport: "running", title: "Intervals", status: "skipped" },
    ]);
    const [legs] = await db.insert(trainingSessions).values([
      { userId: u, date: "2026-12-15", sport: "strength", title: "Legs", durationS: 3600, rpe: 7 },
      { userId: u, date: "2026-12-14", sport: "swimming", durationS: 2700, distanceM: 2500, trainingLoad: 60 },
      { userId: u, date: "2026-12-08", sport: "running", durationS: 1800, distanceM: 5000 },
    ]).returning();
    await db.insert(strengthSets).values([
      { userId: u, sessionId: legs!.id, exercise: "squat", setIndex: 0, reps: 5, weightKg: 100 },
      { userId: u, sessionId: legs!.id, exercise: "squat", setIndex: 1, reps: 5, weightKg: 60, isWarmup: true },
    ]);
    await db.insert(meals).values([
      { userId: u, eatenAt: new Date("2026-12-14T11:00:00Z"), date: "2026-12-14", description: "a", kcal: 2000, proteinG: 120 },
      { userId: u, eatenAt: new Date("2026-12-15T11:00:00Z"), date: "2026-12-15", description: "b", kcal: 2400, proteinG: 140 },
    ]);
    await db.insert(healthDays).values([
      { userId: u, date: "2026-12-14", sleepS: 7 * 3600, hrvMs: 70, weightKg: 80 },
      { userId: u, date: "2026-12-16", sleepS: 6 * 3600, hrvMs: 60, weightKg: 79.4 },
      { userId: u, date: "2026-12-09", sleepS: 8 * 3600, hrvMs: 80 },
    ]);
    const w = await weekSummary(db, u, "2026-12-14");
    expect(w.training).toMatchObject({ sessions: 2, minutes: 105, km: 2.5, strength_volume_kg: 500, vs_last_week: { sessions: 1, minutes: 75, km: -2.5 } });
    expect(w.plan).toMatchObject({ planned: 3, done: 1, skipped: ["2026-12-17 Intervals"], missed: ["2026-12-15 Legs"] });
    expect(w.nutrition).toMatchObject({ days_logged: 2, avg_kcal: 2200, avg_protein_g: 130 });
    expect(w.recovery).toMatchObject({ avg_sleep_h: 6.5, avg_hrv_ms: 65, vs_last_week: { sleep_h: -1.5, hrv_ms: -15 } });
    expect(w.weight).toEqual({ first: 80, last: 79.4, change_kg: -0.6 });
    const viaTool = await runTool(ctx, "get_week_summary", {});
    expect((viaTool.result as { week: { start: string } }).week.start).toBe("2026-12-14");
  });

  it("adds a Sunday review once, then runs it with the summary tool", async () => {
    await ensureWeeklyReview(db);
    await ensureWeeklyReview(db);
    const rs = await db.select().from(reminders).where(and(eq(reminders.userId, ctx.userId), eq(reminders.kind, "weekly_review")));
    expect(rs).toMatchObject([{ timeOfDay: "19:00", days: [7], label: "Weekly review" }]);

    // Deleted by the user: it stays deleted.
    await db.delete(reminders).where(eq(reminders.id, rs[0]!.id));
    await ensureWeeklyReview(db);
    expect(await db.select().from(reminders).where(eq(reminders.kind, "weekly_review"))).toHaveLength(0);
    await db.insert(reminders).values({ userId: ctx.userId, kind: "weekly_review", label: "Weekly review", timeOfDay: "19:00", days: [7] });

    const enc = new Encryptor(Buffer.alloc(32, 6).toString("base64"));
    await db.insert(aiProviders).values({ userId: (await db.select().from(users))[0]!.id, kind: "anthropic", label: "Claude", model: "claude-haiku-5-5", apiKeyEnc: enc.encrypt("sk-test"), isDefault: true });
    const asked: string[] = [];
    const fake: RunTurn = async (_cfg, _ctx, text, exec) => {
      asked.push(text);
      await exec("get_week_summary", {});
      return { text: "Good week: 2 sessions, 105 min. Next week: build on it.", inputTokens: 1, outputTokens: 1 };
    };
    const pushed: string[] = [];
    const pusher = new Pusher(db, enc, async (_s, p) => (pushed.push(p), { statusCode: 201 }));
    const log = { info: () => {}, warn: () => {} };
    expect(await runDueReminders({ db, enc, runTurn: fake, pusher, log }, new Date("2026-12-19T18:01:00Z"))).toBe(0); // Saturday
    expect(await runDueReminders({ db, enc, runTurn: fake, pusher, log }, new Date("2026-12-20T18:01:00Z"))).toBe(1); // Sunday 19:01
    expect(asked[0]).toContain("Scheduled weekly review");
    const [m] = await db.select().from(messages).where(eq(messages.kind, "weekly_review"));
    expect(m!.content).toContain("Good week");

    const c = await buildContext(db, ctx.userId);
    expect(c.system.facts).toContain("Last weekly review");
  });
});
