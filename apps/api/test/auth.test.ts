import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createDb, runMigrations, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken, freshSetupToken } from "../src/auth/pairing.js";
import { Encryptor } from "../src/lib/crypto.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("pairing sign-in (needs TEST_DATABASE_URL)", () => {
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
  const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
    `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
  let owner = "";

  it("first-run code makes the first device the owner, once", async () => {
    expect((await app.inject("/api/setup/status")).json()).toEqual({ needsSetup: true });
    const old = await freshSetupToken(db);
    const t = await freshSetupToken(db); // a restart replaces the old code
    expect((await claim({ token: old.token, displayName: "X" })).statusCode).toBe(400);

    const inspect = await app.inject({ method: "POST", url: "/api/pair/inspect", payload: { token: t.token } });
    expect(inspect.json()).toEqual({ purpose: "setup", needsName: true });
    expect((await claim({ token: t.token })).json()).toEqual({ error: "name_required" }); // does not burn the code
    const res = await claim({ token: t.token, displayName: "Owner" });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ displayName: "Owner", role: "owner" });
    owner = cookieOf(res);
    expect((await claim({ token: t.token, displayName: "Again" })).statusCode).toBe(400);
  });

  it("a second setup code cannot create another owner", async () => {
    const t = await freshSetupToken(db);
    expect((await claim({ token: t.token, displayName: "Intruder" })).json()).toEqual({ error: "already_set_up" });
  });

  it("knows who is signed in and signs out", async () => {
    expect((await app.inject("/api/auth/me")).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: owner } })).json().user.displayName).toBe("Owner");
  });

  it("blocks cross-site POSTs", async () => {
    const res = await app.inject({ method: "POST", url: "/api/pair", headers: { cookie: owner, origin: "https://evil.example" } });
    expect(res.statusCode).toBe(403);
  });

  it("adds a device with a one-time QR code", async () => {
    const { token, path } = (await app.inject({ method: "POST", url: "/api/pair", headers: { cookie: owner } })).json();
    expect(path).toBe(`/pair#${token}`);
    const phone = await claim({ token });
    expect(phone.json().user.displayName).toBe("Owner");
    expect((await claim({ token })).statusCode).toBe(400);
    const devices = (await app.inject({ url: "/api/auth/devices", headers: { cookie: owner } })).json().devices;
    expect(devices).toHaveLength(2);
    const other = devices.find((d: { current: boolean }) => !d.current);
    await app.inject({ method: "DELETE", url: `/api/auth/devices/${other.id}`, headers: { cookie: owner } });
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: cookieOf(phone) } })).statusCode).toBe(401);
  });

  it("recovery code from the CLI signs in as the owner", async () => {
    const [o] = await db.select().from(users).where(eq(users.role, "owner"));
    const t = await createPairingToken(db, { purpose: "recovery", userId: o!.id });
    expect((await claim({ token: t.token })).json().user.role).toBe("owner");
  });

  it("only the owner invites; the invitee picks a name", async () => {
    const inv = (await app.inject({ method: "POST", url: "/api/invites", headers: { cookie: owner }, payload: {} })).json();
    const friend = await claim({ token: inv.token, displayName: "Friend" });
    expect(friend.json().user).toMatchObject({ displayName: "Friend", role: "athlete" });
    const notOwner = await app.inject({ method: "POST", url: "/api/invites", headers: { cookie: cookieOf(friend) }, payload: {} });
    expect(notOwner.statusCode).toBe(403);
  });

  it("logout ends the session", async () => {
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: owner } });
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: owner } })).statusCode).toBe(401);
  });
});
