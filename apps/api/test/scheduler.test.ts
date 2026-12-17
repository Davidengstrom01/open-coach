import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { aiProviders, createDb, dailySummaries, meals, messages, pushSubscriptions, reminders, runMigrations, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import type { RunTurn } from "../src/coach/llm.js";
import { Encryptor } from "../src/lib/crypto.js";
import { Pusher } from "../src/push/push.js";
import { dueAt, zonedInstant } from "../src/scheduler/due.js";
import { runDailySummaries, runDueReminders } from "../src/scheduler/jobs.js";

const TZ = "Europe/Stockholm";

describe("check-in timing", () => {
  it("turns local times into instants, across daylight saving", () => {
    expect(zonedInstant("2026-12-16", "06:00", TZ).toISOString()).toBe("2026-12-16T05:00:00.000Z");
    expect(zonedInstant("2026-07-01", "06:00", TZ).toISOString()).toBe("2026-07-01T04:00:00.000Z");
    expect(zonedInstant("2026-03-29", "06:00", TZ).toISOString()).toBe("2026-03-29T04:00:00.000Z"); // DST starts 02:00
    expect(zonedInstant("2026-10-25", "21:00", TZ).toISOString()).toBe("2026-10-25T20:00:00.000Z"); // DST ends
  });

  const r = { timeOfDay: "06:00", days: [] as number[], enabled: true, lastFiredAt: null as Date | null };
  it("fires once, inside the grace window", () => {
    expect(dueAt(r, new Date("2026-12-16T04:59:00Z"), TZ)).toBeNull();
    expect(dueAt(r, new Date("2026-12-16T05:00:30Z"), TZ)?.toISOString()).toBe("2026-12-16T05:00:00.000Z");
    expect(dueAt(r, new Date("2026-12-16T05:40:00Z"), TZ)).not.toBeNull();
    expect(dueAt(r, new Date("2026-12-16T05:50:00Z"), TZ)).toBeNull(); // too late: skipped
    expect(dueAt({ ...r, lastFiredAt: new Date("2026-12-16T05:00:00Z") }, new Date("2026-12-16T05:01:00Z"), TZ)).toBeNull();
    expect(dueAt({ ...r, lastFiredAt: new Date("2026-12-15T05:00:00Z") }, new Date("2026-12-16T05:01:00Z"), TZ)).not.toBeNull();
  });
  it("respects weekdays and switched-off reminders", () => {
    const wed = new Date("2026-12-16T05:01:00Z");
    expect(dueAt({ ...r, days: [1, 2] }, wed, TZ)).toBeNull();
    expect(dueAt({ ...r, days: [3] }, wed, TZ)).not.toBeNull();
    expect(dueAt({ ...r, enabled: false }, wed, TZ)).toBeNull();
    expect(dueAt({ ...r, timeOfDay: null }, wed, TZ)).toBeNull();
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("scheduled check-ins, summaries and push (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = "";
  let userId = "";
  const enc = new Encryptor(Buffer.alloc(32, 5).toString("base64"));
  const asked: { text: string; tools: number }[] = [];
  const fakeTurn: RunTurn = async (_cfg, ctx, text) => {
    asked.push({ text, tools: ctx.tools.length });
    if (text.includes("morning")) return { text: "Morning! Today: easy swim, 2 km. Protein focus.", inputTokens: 1, outputTokens: 1 };
    if (text.includes("evening")) return { text: "How did today go?", inputTokens: 1, outputTokens: 1 };
    return { text: "Lunch logged, nothing else.", inputTokens: 1, outputTokens: 1 };
  };
  const pushed: { endpoint: string; payload: { title: string; body: string } }[] = [];
  let pushStatus = 201;
  const pusher = new Pusher({} as Db, enc, async (sub, payload) => {
    if (pushStatus >= 400) throw Object.assign(new Error("gone"), { statusCode: pushStatus });
    pushed.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    return { statusCode: pushStatus };
  });
  const log = { info: () => {}, warn: () => {} };

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    (pusher as unknown as { db: Db }).db = db;
    app = await buildApp({ db, enc, pusher, cookieSecure: false, logger: false, runTurn: fakeTurn });
    const t = await createPairingToken(db, "setup");
    const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token: t.token, displayName: "Me" } });
    cookie = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
    const [u] = await db.update(users).set({ timezone: TZ }).returning();
    userId = u!.id;
    await db.insert(aiProviders).values({ userId, kind: "anthropic", label: "Claude", model: "claude-haiku-5-5", apiKeyEnc: enc.encrypt("k"), isDefault: true });
    await db.insert(reminders).values([
      { userId, kind: "followup_am", label: "Morning plan", timeOfDay: "06:00" },
      { userId, kind: "followup_pm", label: "Evening follow-up", timeOfDay: "21:00" },
    ]);
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  it("the phone subscribes to notifications", async () => {
    const key = (await app.inject({ url: "/api/push/key", headers: { cookie } })).json();
    expect(key.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    const sub = { endpoint: "https://push.example/abc", keys: { p256dh: "BAbc", auth: "xyz" } };
    expect((await app.inject({ method: "POST", url: "/api/push/subscribe", headers: { cookie }, payload: sub })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/push/status", headers: { cookie } })).json().endpoints).toEqual([sub.endpoint]);
    expect((await app.inject({ method: "POST", url: "/api/push/test", headers: { cookie } })).json()).toEqual({ sent: 1 });
  });

  it("sends the morning plan once, in the chat and as a notification", async () => {
    pushed.length = 0;
    const now = new Date("2026-12-16T05:02:00Z"); // 06:02 in Stockholm
    expect(await runDueReminders({ db, enc, runTurn: fakeTurn, pusher, log }, now)).toBe(1);
    expect(asked.at(-1)!.text).toMatch(/Scheduled morning check-in/);
    const ms = await db.select().from(messages);
    expect(ms.map((m) => [m.role, m.kind])).toEqual([["assistant", "followup_am"]]); // no fake user message
    expect(pushed[0]!.payload).toMatchObject({ title: "Today's plan", body: "Morning! Today: easy swim, 2 km. Protein focus." });
    expect(await runDueReminders({ db, enc, runTurn: fakeTurn, pusher, log }, new Date("2026-12-16T05:03:00Z"))).toBe(0);

    const chat = (await app.inject({ url: "/api/chat/messages", headers: { cookie } })).json().messages;
    expect(chat.at(-1)).toMatchObject({ role: "assistant", kind: "followup_am" });
    const after = (await app.inject({ url: `/api/chat/messages?after=${chat.at(-1).id}`, headers: { cookie } })).json().messages;
    expect(after).toEqual([]);
  });

  it("drops a subscription the push service says is gone", async () => {
    pushStatus = 410;
    expect(await runDueReminders({ db, enc, runTurn: fakeTurn, pusher, log }, new Date("2026-12-16T20:01:00Z"))).toBe(1);
    expect(await db.select().from(pushSubscriptions)).toHaveLength(0);
    pushStatus = 201;
  });

  it("writes yesterday's diary entry after 03:00, once, without tools", async () => {
    await db.insert(meals).values({ userId, eatenAt: new Date("2026-12-16T11:00:00Z"), date: "2026-12-16", description: "lunch", kcal: 650 });
    expect(await runDailySummaries({ db, enc, runTurn: fakeTurn, pusher, log }, new Date("2026-12-17T01:00:00Z"))).toBe(0); // 02:00 local: too early
    expect(await runDailySummaries({ db, enc, runTurn: fakeTurn, pusher, log }, new Date("2026-12-17T02:30:00Z"))).toBe(1);
    expect(asked.at(-1)!.tools).toBe(0);
    const [s] = await db.select().from(dailySummaries);
    expect(s).toMatchObject({ date: "2026-12-16", summary: "Lunch logged, nothing else." });
    expect(await runDailySummaries({ db, enc, runTurn: fakeTurn, pusher, log }, new Date("2026-12-17T04:00:00Z"))).toBe(0);
  });
});
