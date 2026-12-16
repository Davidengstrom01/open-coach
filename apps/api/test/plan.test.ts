import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { createDb, plannedSessions, plans, runMigrations, users, type Db } from "@open-coach/db";
import { undoWrite } from "../src/coach/audit.js";
import { runTool, type ToolContext } from "../src/coach/tools.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("coach plan tools (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let ctx: ToolContext;
  const sessions = () => db.select().from(plannedSessions).orderBy(asc(plannedSessions.date), asc(plannedSessions.title));

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    const [u] = await db.insert(users).values({ displayName: "Me", timezone: "Europe/Stockholm" }).returning();
    ctx = { db, userId: u!.id, tz: "Europe/Stockholm", today: "2026-12-16" };
    const [p] = await db.insert(plans).values({ userId: u!.id, name: "Week", startsOn: "2026-12-14" }).returning();
    await db.insert(plannedSessions).values([
      { userId: u!.id, planId: p!.id, date: "2026-12-15", sport: "rest", title: "Rest", status: "done" },
      { userId: u!.id, planId: p!.id, date: "2026-12-16", sport: "swimming", title: "TEST – 400 m", details: { description: "400 m TT" } },
      { userId: u!.id, planId: p!.id, date: "2026-12-17", sport: "strength", title: "Upper + 5 km test" },
    ]);
  });
  afterAll(async () => {
    await db?.pool.end();
  });

  it("moves a session after poor recovery, and undo moves it back", async () => {
    const swim = (await sessions()).find((s) => s.title.startsWith("TEST"))!;
    const out = await runTool(ctx, "update_planned_session", { session_id: swim.id, date: "2026-12-18", reason: "poor recovery" });
    expect(out.receipt).toBe("Moved · TEST – 400 m → 2026-12-18 · poor recovery");
    expect((await sessions()).find((s) => s.id === swim.id)!.date).toBe("2026-12-18");
    expect(await undoWrite(db, ctx.userId, out.auditId!)).toBe(true);
    expect((await sessions()).find((s) => s.id === swim.id)!.date).toBe("2026-12-16");
  });

  it("swaps content and keeps the reason; skips a session", async () => {
    const swim = (await sessions()).find((s) => s.title.startsWith("TEST"))!;
    const swap = await runTool(ctx, "update_planned_session", { session_id: swim.id, title: "Easy technique swim", description: "1.5 km easy, drills", reason: "HRV 46" });
    expect(swap.receipt).toBe("Plan changed · Easy technique swim · HRV 46");
    const after = (await sessions()).find((s) => s.id === swim.id)!;
    expect(after.details).toMatchObject({ description: "1.5 km easy, drills", change_reason: "HRV 46" });
    const upper = (await sessions()).find((s) => s.title.startsWith("Upper"))!;
    expect((await runTool(ctx, "update_planned_session", { session_id: upper.id, status: "skipped" })).receipt).toBe("Skipped · Upper + 5 km test");
  });

  it("writes next week in one go, and one undo takes it all back", async () => {
    await runTool(ctx, "add_planned_session", { date: "2026-12-22", sport: "swimming", title: "Old Tue swim", description: "x" });
    const week = {
      week_start: "2026-12-21",
      sessions: [
        { date: "2026-12-21", sport: "strength", title: "Lower: squat 5RM", description: "Work up to 5RM" },
        { date: "2026-12-22", sport: "swimming", title: "Threshold IM day", description: "IM sets", options: ["Fins & paddles speed set"] },
        { date: "2026-12-27", sport: "rest", title: "Rest", description: "Walk + mobility" },
      ],
    };
    const out = await runTool(ctx, "plan_week", week);
    expect(out.receipt).toBe("Planned week of 2026-12-21 · 2 sessions (replaced 1)");
    const next = (await sessions()).filter((s) => s.date >= "2026-12-21");
    expect(next.map((s) => s.title)).toEqual(["Lower: squat 5RM", "Threshold IM day", "Rest"]);
    expect(next[1]!.options).toEqual(["Fins & paddles speed set"]);

    expect(await undoWrite(db, ctx.userId, out.auditId!)).toBe(true);
    expect((await sessions()).filter((s) => s.date >= "2026-12-21").map((s) => s.title)).toEqual(["Old Tue swim"]);
  });

  it("keeps done and skipped sessions when replacing a week", async () => {
    const out = await runTool(ctx, "plan_week", { week_start: "2026-12-14", sessions: [{ date: "2026-12-19", sport: "swimrun", title: "Brick", description: "Swim then run" }] });
    const week = (await sessions()).filter((s) => s.date <= "2026-12-20");
    expect(week.map((s) => `${s.title}:${s.status}`)).toEqual(["Rest:done", "Upper + 5 km test:skipped", "Brick:planned"]);
    await undoWrite(db, ctx.userId, out.auditId!);
  });

  it("rejects a week that doesn't start on Monday or spills over", async () => {
    expect((await runTool(ctx, "plan_week", { week_start: "2026-12-22", sessions: [{ date: "2026-12-22", sport: "rest", title: "R", description: "r" }] })).result).toEqual({ error: "week_start must be a Monday." });
    expect((await runTool(ctx, "plan_week", { week_start: "2026-12-21", sessions: [{ date: "2026-12-28", sport: "rest", title: "R", description: "r" }] })).isError).toBe(true);
  });

  it("logging a planned session marks it done", async () => {
    const swim = (await sessions()).find((s) => s.sport === "swimming" && s.date === "2026-12-16")!;
    await runTool(ctx, "log_training", { sport: "swimming", title: "Easy swim", duration_min: 35, distance_km: 1.5, planned_session_id: swim.id });
    expect((await db.select().from(plannedSessions).where(eq(plannedSessions.id, swim.id)))[0]!.status).toBe("done");
  });
});
