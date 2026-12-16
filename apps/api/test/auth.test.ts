import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, sql } from "drizzle-orm";
import { authSessions, createDb, runMigrations, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { Encryptor } from "../src/lib/crypto.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("pairing: one server, one phone (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    // This test wipes the database: refuse anything not clearly a test database.
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    app = await buildApp({ db, enc: new Encryptor(Buffer.alloc(32, 1).toString("base64")), cookieSecure: false, logger: false });
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  const claim = (payload: object) => app.inject({ method: "POST", url: "/api/pair/claim", payload });
  const me = (cookie: string) => app.inject({ url: "/api/auth/me", headers: { cookie } });
  const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
    `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
  let phone = "";

  it("first-run code creates the user on the phone that claims it", async () => {
    expect((await app.inject("/api/setup/status")).json()).toEqual({ needsSetup: true });
    const old = await createPairingToken(db, "setup");
    const t = await createPairingToken(db, "setup"); // a restart replaces the old code
    expect((await claim({ token: old.token, displayName: "X" })).statusCode).toBe(400);

    const inspect = await app.inject({ method: "POST", url: "/api/pair/inspect", payload: { token: t.token } });
    expect(inspect.json()).toEqual({ needsName: true });
    expect((await claim({ token: t.token })).json()).toEqual({ error: "name_required" }); // code not burned
    const res = await claim({ token: t.token, displayName: "Me" });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.displayName).toBe("Me");
    phone = cookieOf(res);
    expect((await me(phone)).statusCode).toBe(200);
    expect((await claim({ token: t.token, displayName: "Again" })).statusCode).toBe(400);
    expect((await app.inject("/api/setup/status")).json()).toEqual({ needsSetup: false });
  });

  it("has no invite or add-device routes", async () => {
    expect((await app.inject({ method: "POST", url: "/api/invites", headers: { cookie: phone }, payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/pair", headers: { cookie: phone }, payload: {} })).statusCode).toBe(404);
  });

  it("blocks cross-site POSTs", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: phone, origin: "https://evil.example" } });
    expect(res.statusCode).toBe(403);
  });

  it("a recovery code signs a new phone in and the old phone out", async () => {
    const t = await createPairingToken(db, "recovery");
    expect((await app.inject({ method: "POST", url: "/api/pair/inspect", payload: { token: t.token } })).json()).toEqual({ needsName: false });
    const res = await claim({ token: t.token });
    expect(res.json().user.displayName).toBe("Me");
    expect((await me(phone)).statusCode).toBe(401);
    phone = cookieOf(res);
    expect((await me(phone)).statusCode).toBe(200);
    const [n] = await db.select({ n: count() }).from(authSessions);
    expect(n!.n).toBe(1);
  });

  it("sessions last 14 days and renew with use", async () => {
    const { eq } = await import("drizzle-orm");
    const day = 24 * 60 * 60 * 1000;
    const [s] = await db.select().from(authSessions);
    const left = s!.expiresAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(13.9 * day);
    expect(left).toBeLessThanOrEqual(14 * day);

    await db.update(authSessions).set({ expiresAt: new Date(Date.now() + 2 * day) }).where(eq(authSessions.id, s!.id));
    const res = await me(phone);
    expect(res.statusCode).toBe(200);
    expect(res.cookies.some((c) => c.name === "oc_session")).toBe(true); // cookie refreshed
    const [renewed] = await db.select().from(authSessions);
    expect(renewed!.expiresAt.getTime() - Date.now()).toBeGreaterThan(13.9 * day);

    await db.update(authSessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(authSessions.id, s!.id));
    expect((await me(phone)).statusCode).toBe(401);
  });

  it("logout ends the session", async () => {
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: phone } });
    expect((await me(phone)).statusCode).toBe(401);
  });
});
