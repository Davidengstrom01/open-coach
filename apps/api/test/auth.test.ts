import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, eq, sql } from "drizzle-orm";
import { aiProviders, appConfig, authSessions, createDb, meals, runMigrations, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { Encryptor } from "../src/lib/crypto.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("pairing and people: one server, a few people, one phone each (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  const enc = new Encryptor(Buffer.alloc(32, 1).toString("base64"));

  beforeAll(async () => {
    // This test wipes the database: refuse anything not clearly a test database.
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    app = await buildApp({ db, enc, cookieSecure: false, logger: false, listModels: async () => ["claude-haiku-5-5"] });
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  const claim = (payload: object) => app.inject({ method: "POST", url: "/api/pair/claim", payload });
  const inspect = (token: string) => app.inject({ method: "POST", url: "/api/pair/inspect", payload: { token } });
  const me = (cookie: string) => app.inject({ url: "/api/auth/me", headers: { cookie } });
  const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
    `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
  const as = (cookie: string, method: "GET" | "POST" | "PUT" | "DELETE", path: string, payload?: object) =>
    app.inject({ method, url: path, headers: { cookie }, ...(payload ? { payload } : {}) });
  let owner = "";
  let anna = "";
  let bo = "";

  it("first-run code makes the owner on the phone that claims it", async () => {
    expect((await app.inject("/api/setup/status")).json()).toEqual({ needsSetup: true });
    const old = await createPairingToken(db, "setup");
    const t = await createPairingToken(db, "setup"); // a restart replaces the old code
    expect((await claim({ token: old.token, displayName: "X" })).statusCode).toBe(400);
    expect((await inspect(t.token)).json()).toEqual({ needsName: true, invitedBy: null });
    expect((await claim({ token: t.token })).json()).toEqual({ error: "name_required" }); // code not burned
    const res = await claim({ token: t.token, displayName: "David" });
    expect(res.json().user).toMatchObject({ displayName: "David", role: "owner" });
    owner = cookieOf(res);
    expect((await me(owner)).statusCode).toBe(200);
    expect((await claim({ token: t.token, displayName: "Again" })).statusCode).toBe(400);
    expect((await app.inject("/api/setup/status")).json()).toEqual({ needsSetup: false });
  });

  it("a stray setup code can't sign anyone in once there is an owner", async () => {
    const t = await createPairingToken(db, "setup");
    expect((await claim({ token: t.token, displayName: "Intruder" })).statusCode).toBe(400);
  });

  it("anyone signed in can invite; an invite makes a new person with their own account", async () => {
    expect((await app.inject({ method: "POST", url: "/api/invites", payload: {} })).statusCode).toBe(401);
    const inv = (await as(owner, "POST", "/api/invites", {})).json();
    expect(inv.path).toMatch(/^\/pair#/);
    expect(new Date(inv.expiresAt).getTime() - Date.now()).toBeGreaterThan(23.9 * 3600_000); // 24 hours
    expect((await inspect(inv.token)).json()).toEqual({ needsName: true, invitedBy: "David" });
    expect((await claim({ token: inv.token })).json()).toEqual({ error: "name_required" });
    const res = await claim({ token: inv.token, displayName: "Anna" });
    expect(res.json().user).toMatchObject({ displayName: "Anna", role: "member" });
    anna = cookieOf(res);
    expect((await claim({ token: inv.token, displayName: "Anna again" })).statusCode).toBe(400); // once
    expect((await me(owner)).statusCode).toBe(200); // the owner stays signed in

    // An invited person can invite the next one.
    const inv2 = (await as(anna, "POST", "/api/invites", {})).json();
    const res2 = await claim({ token: inv2.token, displayName: "Bo" });
    bo = cookieOf(res2);
    const people = (await as(bo, "GET", "/api/people")).json();
    expect(people).toMatchObject({ canRemove: false });
    expect(people.people.map((p: { displayName: string; invitedBy: string | null }) => [p.displayName, p.invitedBy])).toEqual([["David", null], ["Anna", "David"], ["Bo", "Anna"]]);
  });

  it("an expired invite doesn't work", async () => {
    const inv = (await as(owner, "POST", "/api/invites", {})).json();
    await db.execute(sql`update pairing_tokens set expires_at = now() - interval '1 minute' where used_at is null and purpose = 'invite'`);
    expect((await claim({ token: inv.token, displayName: "Late" })).statusCode).toBe(400);
  });

  it("keeps everyone's data and AI apart", async () => {
    const [a] = await db.select().from(users).where(eq(users.displayName, "Anna"));
    await db.insert(meals).values({ userId: a!.id, eatenAt: new Date(), date: new Date().toISOString().slice(0, 10), description: "Anna's lunch", kcal: 600 });
    expect(JSON.stringify((await as(anna, "GET", "/api/dashboard/diet")).json())).toContain("Anna's lunch");
    expect(JSON.stringify((await as(owner, "GET", "/api/dashboard/diet")).json())).not.toContain("Anna's lunch");

    // Before the owner has an AI, nobody has one.
    expect((await as(anna, "GET", "/api/ai/status")).json()).toEqual({ configured: false, sharedAvailable: false });
    await as(owner, "PUT", "/api/ai/provider", { kind: "anthropic", apiKey: "sk-ant-owner-1234", model: "claude-haiku-5-5" });
    expect((await as(owner, "GET", "/api/ai/status")).json()).toMatchObject({ sharing: true, provider: { keyHint: "…1234", sharedBy: null } });

    // Everyone else uses the owner's AI, without ever seeing any of the key.
    const shared = (await as(anna, "GET", "/api/ai/status")).json();
    expect(shared).toMatchObject({ configured: true, provider: { label: "Claude (Anthropic)", model: "claude-haiku-5-5", keyHint: null, sharedBy: "David" } });
    expect(JSON.stringify(shared)).not.toContain("1234");
    const { providerConfig } = await import("../src/coach/turn.js");
    const [a2] = await db.select().from(users).where(eq(users.displayName, "Anna"));
    expect((await providerConfig(db, enc, a2!.id))?.apiKey).toBe("sk-ant-owner-1234"); // the server uses it on Anna's behalf

    // Only the owner switches sharing; off means others need their own.
    expect((await as(anna, "PUT", "/api/ai/sharing", { share: false })).statusCode).toBe(403);
    expect((await as(owner, "PUT", "/api/ai/sharing", { share: false })).json().sharing).toBe(false);
    expect((await as(anna, "GET", "/api/ai/status")).json()).toEqual({ configured: false, sharedAvailable: false });
    await as(owner, "PUT", "/api/ai/sharing", { share: true });

    // Anyone can connect their own instead, and go back to the shared one.
    await as(anna, "PUT", "/api/ai/provider", { kind: "anthropic", apiKey: "sk-ant-anna-5678", model: "claude-haiku-5-5" });
    expect((await as(anna, "GET", "/api/ai/status")).json()).toMatchObject({ sharedAvailable: true, provider: { keyHint: "…5678", sharedBy: null } });
    expect((await as(owner, "GET", "/api/ai/status")).json().provider.keyHint).toBe("…1234"); // Anna's key didn't replace it
    expect(await db.select().from(aiProviders)).toHaveLength(2);
    expect((await as(anna, "DELETE", "/api/ai/provider")).json().provider.sharedBy).toBe("David");
    expect(await db.select().from(aiProviders)).toHaveLength(1);
  });

  it("only the owner removes people, never themselves, and removal deletes their data", async () => {
    const [b] = await db.select().from(users).where(eq(users.displayName, "Bo"));
    const [o] = await db.select().from(users).where(eq(users.displayName, "David"));
    expect((await as(anna, "DELETE", `/api/people/${b!.id}`)).statusCode).toBe(403);
    expect((await as(owner, "DELETE", `/api/people/${o!.id}`)).statusCode).toBe(400);
    await db.insert(appConfig).values({ key: `calendar_feed:${b!.id}`, value: "x" });
    expect((await as(owner, "DELETE", `/api/people/${b!.id}`)).json()).toEqual({ removed: true });
    expect((await me(bo)).statusCode).toBe(401);
    expect(await db.select().from(appConfig).where(eq(appConfig.key, `calendar_feed:${b!.id}`))).toHaveLength(0);
    expect((await as(owner, "DELETE", `/api/people/${b!.id}`)).statusCode).toBe(404);
  });

  it("blocks cross-site POSTs", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: owner, origin: "https://evil.example" } });
    expect(res.statusCode).toBe(403);
  });

  it("a recovery code signs that person's new phone in and only their old phone out", async () => {
    const [a] = await db.select().from(users).where(eq(users.displayName, "Anna"));
    const t = await createPairingToken(db, "recovery", { forUserId: a!.id });
    expect((await inspect(t.token)).json()).toEqual({ needsName: false, invitedBy: null });
    const res = await claim({ token: t.token });
    expect(res.json().user.displayName).toBe("Anna");
    expect((await me(anna)).statusCode).toBe(401);
    expect((await me(owner)).statusCode).toBe(200);
    anna = cookieOf(res);
    const [n] = await db.select({ n: count() }).from(authSessions).where(eq(authSessions.userId, a!.id));
    expect(n!.n).toBe(1);
  });

  it("sessions last 14 days and renew with use", async () => {
    const day = 24 * 60 * 60 * 1000;
    const [o] = await db.select().from(users).where(eq(users.role, "owner"));
    const [s] = await db.select().from(authSessions).where(eq(authSessions.userId, o!.id));
    const left = s!.expiresAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(13.9 * day);
    expect(left).toBeLessThanOrEqual(14 * day);

    await db.update(authSessions).set({ expiresAt: new Date(Date.now() + 2 * day) }).where(eq(authSessions.id, s!.id));
    const res = await me(owner);
    expect(res.statusCode).toBe(200);
    expect(res.cookies.some((c) => c.name === "oc_session")).toBe(true); // cookie refreshed
    const [renewed] = await db.select().from(authSessions).where(eq(authSessions.id, s!.id));
    expect(renewed!.expiresAt.getTime() - Date.now()).toBeGreaterThan(13.9 * day);

    await db.update(authSessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(authSessions.id, s!.id));
    expect((await me(owner)).statusCode).toBe(401);
  });

  it("logout ends the session", async () => {
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: anna } });
    expect((await me(anna)).statusCode).toBe(401);
  });
});
