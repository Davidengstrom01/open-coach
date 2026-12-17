import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createDb, goals, healthDays, meals, messages, plannedSessions, runMigrations, trainingSessions, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { addDays, localDate } from "../src/coach/time.js";
import { runTool, type ToolContext } from "../src/coach/tools.js";
import { Encryptor } from "../src/lib/crypto.js";
import { Pusher } from "../src/push/push.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("friends and joint workouts (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const enc = new Encryptor(Buffer.alloc(32, 3).toString("base64"));
  const cookies: Record<string, string> = {};
  const ids: Record<string, string> = {};
  let today = "";
  const pushed: string[] = [];

  const as = (who: string, method: "GET" | "POST" | "PUT" | "DELETE", path: string, payload?: object) =>
    app.inject({ method, url: path, headers: { cookie: cookies[who]! }, ...(payload ? { payload } : {}) });
  const ctxOf = (who: string): ToolContext => ({ db, userId: ids[who]!, tz: "Europe/Stockholm", today });

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    const pusher = new Pusher(db, enc, async () => ({ statusCode: 201 }));
    (pusher as unknown as { notify: (u: string, p: { title: string }) => Promise<number> }).notify = async (u, p) => (pushed.push(`${u}:${p.title}`), 1);
    app = await buildApp({ db, enc, pusher, cookieSecure: false, logger: false });
    const claim = async (token: string, name: string) => {
      const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token, displayName: name } });
      cookies[name] = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
      ids[name] = res.json().user.id;
    };
    await claim((await createPairingToken(db, "setup")).token, "David");
    await claim((await as("David", "POST", "/api/invites", {})).json().token, "Anna");
    await claim((await as("David", "POST", "/api/invites", {})).json().token, "Bo");
    today = localDate("Europe/Stockholm");
    await db.insert(goals).values({ userId: ids.Anna!, title: "10 km under 45:00", target: { source: "test", name: "10 km run", value: 2700, unit: "s", direction: "down" } });
    await db.insert(trainingSessions).values({ userId: ids.Anna!, date: addDays(today, -2), sport: "running", title: "Intervals", durationS: 2700, distanceM: 8000, notes: "knee felt off" });
    await db.insert(meals).values({ userId: ids.Anna!, eatenAt: new Date(), date: today, description: "Anna's secret lunch", kcal: 700 });
    await db.insert(healthDays).values({ userId: ids.Anna!, date: today, weightKg: 61.5 });
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  it("becomes friends only when the other person accepts", async () => {
    expect((await as("David", "POST", `/api/friends/${ids.Anna}`, {})).json()).toEqual({ status: "requested" });
    expect((await as("David", "GET", `/api/friends/${ids.Anna}/profile`)).statusCode).toBe(404); // not yet
    const anna = (await as("Anna", "GET", "/api/friends")).json();
    expect(anna.incoming).toMatchObject([{ name: "David" }]);
    expect(anna.sharing).toEqual({ goals: false, events: false, training: false, joint: false }); // all off by default
    expect((await as("Bo", "POST", `/api/friends/requests/${anna.incoming[0].requestId}`, { accept: true })).statusCode).toBe(404); // not Bo's to answer
    expect((await as("Anna", "POST", `/api/friends/requests/${anna.incoming[0].requestId}`, { accept: true })).json()).toEqual({ status: "friends" });
    expect((await as("David", "GET", "/api/friends")).json().friends).toMatchObject([{ name: "Anna" }]);

    // Asking someone who already asked you accepts it.
    await as("Bo", "POST", `/api/friends/${ids.David}`, {});
    expect((await as("David", "POST", `/api/friends/${ids.Bo}`, {})).json()).toEqual({ status: "friends" });
    expect((await as("David", "DELETE", `/api/friends/${ids.Bo}`)).json()).toEqual({ removed: true });
    expect((await as("David", "GET", `/api/friends/${ids.Bo}/profile`)).statusCode).toBe(404);
  });

  it("shows friends only what they switched on, and never chat, health, food or notes", async () => {
    const none = (await as("David", "GET", `/api/friends/${ids.Anna}/profile`)).json();
    expect(none).toEqual({ id: ids.Anna, name: "Anna", shares: { goals: false, events: false, training: false, joint: false } });

    await as("Anna", "PUT", "/api/friends/sharing", { goals: true, events: false, training: true, joint: false });
    const p = (await as("David", "GET", `/api/friends/${ids.Anna}/profile`)).json();
    expect(p.goals).toMatchObject([{ title: "10 km under 45:00" }]);
    expect(p.events).toBeUndefined();
    expect(p.training.recent).toMatchObject([{ sport: "running", title: "Intervals", minutes: 45, km: 8 }]);
    const all = JSON.stringify(p);
    for (const secret of ["knee felt off", "secret lunch", "61.5"]) expect(all).not.toContain(secret);
  });

  it("builds a joint session only with the friend's permission, and only lands it when they join", async () => {
    expect((await runTool(ctxOf("David"), "get_friend_for_joint", { friend: "Anna" })).result).toMatchObject({ error: expect.stringMatching(/doesn't allow joint/) });
    expect((await runTool(ctxOf("David"), "get_friend_for_joint", { friend: "Bo" })).result).toMatchObject({ error: expect.stringMatching(/No single friend/) });

    await as("Anna", "PUT", "/api/friends/sharing", { goals: true, events: false, training: true, joint: true });
    const data = (await runTool(ctxOf("David"), "get_friend_for_joint", { friend: "an" })).result as { name: string; goals_by_need: { id: string; title: string }[]; last_14_days: string[] };
    expect(data.name).toBe("Anna");
    expect(data.goals_by_need[0]!.title).toBe("10 km under 45:00");
    expect(JSON.stringify(data)).not.toContain("knee felt off");

    const date = addDays(today, 3);
    const bad = await runTool(ctxOf("David"), "propose_joint_session", { friend: "Anna", date, sport: "running", title: "Track", plan: "x", friend_goal_id: "00000000-0000-0000-0000-000000000000" });
    expect(bad.result).toMatchObject({ error: expect.stringMatching(/No such goal/) });
    const prop = await runTool(ctxOf("David"), "propose_joint_session", {
      friend: "Anna", date, sport: "running", title: "Track intervals together", plan: "Warm-up 15 min, 6 × 1 km, cool-down",
      for_user: "1 km at 4:20", for_friend: "1 km at 4:35", friend_goal_id: data.goals_by_need[0]!.id,
    });
    expect(prop.receipt).toBe(`Invited Anna · Track intervals together · ${date}`);
    expect(pushed).toContain(`${ids.Anna}:David wants to train together`);
    expect(await db.select().from(plannedSessions)).toHaveLength(0); // nothing lands before she answers

    const chat = (await as("Anna", "GET", "/api/chat/messages")).json().messages;
    const invite = chat.find((m: { action?: { type: string } }) => m.action?.type === "joint");
    expect(invite).toMatchObject({ text: `David invites you to train together · Track intervals together · ${date}`, action: { status: "proposed" } });
    const jointId = invite.action.jointId;
    expect((await as("Anna", "GET", `/api/joint/${jointId}`)).json()).toMatchObject({ plan: "Warm-up 15 min, 6 × 1 km, cool-down", yourPart: "1 km at 4:35", invited: true });
    expect((await as("Bo", "GET", `/api/joint/${jointId}`)).statusCode).toBe(404);
    expect((await as("David", "POST", `/api/joint/${jointId}`, { accept: true })).statusCode).toBe(404); // only the invitee answers

    expect((await as("Anna", "POST", `/api/joint/${jointId}`, { accept: true })).json()).toEqual({ status: "accepted" });
    expect((await as("Anna", "POST", `/api/joint/${jointId}`, { accept: false })).statusCode).toBe(409);
    const ps = await db.select().from(plannedSessions);
    expect(ps.map((x) => x.title).sort()).toEqual(["Track intervals together (with Anna)", "Track intervals together (with David)"]);
    const hers = ps.find((x) => x.userId === ids.Anna)!;
    expect(hers.goalId).toBe(data.goals_by_need[0]!.id);
    expect((hers.details as { description: string }).description).toContain("Your part: 1 km at 4:35");
    expect(pushed).toContain(`${ids.David}:Anna is in!`);
    const davidChat = (await db.select().from(messages).where(eq(messages.userId, ids.David!))).map((m) => m.receipt);
    expect(davidChat).toContain(`Training with Anna · Track intervals together · ${date} · added to your plan`);
  });

  it("labels weekly reviews in the chat", async () => {
    await db.insert(messages).values({ userId: ids.David!, role: "assistant", kind: "weekly_review", content: "Good week." });
    const chat = (await as("David", "GET", "/api/chat/messages")).json().messages;
    expect(chat.find((m: { text: string }) => m.text === "Good week.").kind).toBe("weekly_review");
  });
});
