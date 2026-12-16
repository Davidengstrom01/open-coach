import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, runMigrations, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { Encryptor } from "../src/lib/crypto.js";
import { totpAt } from "../src/lib/totp.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("auth flow (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let setupCode: string | null = "test-setup-code";
  const pw = "a long test password";

  beforeAll(async () => {
    // This test wipes the database: refuse anything not clearly a test database.
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    app = await buildApp({
      db,
      enc: new Encryptor(Buffer.alloc(32, 1).toString("base64")),
      setupCode: () => setupCode,
      clearSetupCode: () => (setupCode = null),
      cookieSecure: false,
      logger: false,
    });
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
    `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;

  let owner = "";

  it("needs setup and refuses a wrong setup code", async () => {
    expect((await app.inject("/api/setup/status")).json()).toEqual({ needsSetup: true });
    const res = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { setupCode: "nope", email: "owner@example.com", displayName: "Owner", password: pw },
    });
    expect(res.statusCode).toBe(403);
  });

  it("creates the owner with the setup code, only once", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { setupCode: "test-setup-code", email: "Owner@Example.com", displayName: "Owner", password: pw },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ email: "owner@example.com", role: "owner" });
    owner = cookieOf(res);
    const again = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { setupCode: "test-setup-code", email: "x@example.com", displayName: "X", password: pw },
    });
    expect(again.statusCode).toBe(409);
  });

  it("signs in, out and rejects bad passwords", async () => {
    expect((await app.inject("/api/auth/me")).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: owner } })).statusCode).toBe(200);
    const bad = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "owner@example.com", password: "wrong password!!" } });
    expect(bad.statusCode).toBe(401);
    const ok = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "owner@example.com", password: pw } });
    expect(ok.statusCode).toBe(200);
    const c = cookieOf(ok);
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: c } });
    expect((await app.inject({ url: "/api/auth/me", headers: { cookie: c } })).statusCode).toBe(401);
  });

  it("blocks cross-site POSTs", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/pair",
      headers: { cookie: owner, origin: "https://evil.example" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("pairs a new device with a one-time QR token", async () => {
    const pair = await app.inject({ method: "POST", url: "/api/auth/pair", headers: { cookie: owner } });
    const { token, path } = pair.json();
    expect(path).toBe(`/pair#${token}`);
    const claim = await app.inject({ method: "POST", url: "/api/auth/pair/claim", payload: { token } });
    expect(claim.statusCode).toBe(200);
    expect(claim.json().user.email).toBe("owner@example.com");
    const reuse = await app.inject({ method: "POST", url: "/api/auth/pair/claim", payload: { token } });
    expect(reuse.statusCode).toBe(400);
    const devices = await app.inject({ url: "/api/auth/devices", headers: { cookie: owner } });
    expect(devices.json().devices.length).toBeGreaterThanOrEqual(2);
  });

  it("enables TOTP and then requires it at sign-in", async () => {
    const setup = await app.inject({ method: "POST", url: "/api/auth/totp/setup", headers: { cookie: owner } });
    const { secret, uri } = setup.json();
    expect(uri).toContain("otpauth://totp/");
    const wrong = await app.inject({ method: "POST", url: "/api/auth/totp/enable", headers: { cookie: owner }, payload: { code: "000000" } });
    expect(wrong.statusCode).toBe(400);
    const en = await app.inject({ method: "POST", url: "/api/auth/totp/enable", headers: { cookie: owner }, payload: { code: totpAt(secret, Date.now()) } });
    expect(en.statusCode).toBe(200);
    const noCode = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "owner@example.com", password: pw } });
    expect(noCode.json()).toEqual({ error: "totp_required" });
    const withCode = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "owner@example.com", password: pw, totp: totpAt(secret, Date.now()) },
    });
    expect(withCode.statusCode).toBe(200);
  });

  it("lets only the owner invite, and the invite works once", async () => {
    const inv = await app.inject({ method: "POST", url: "/api/invites", headers: { cookie: owner }, payload: { role: "athlete" } });
    const { token } = inv.json();
    const accept = await app.inject({
      method: "POST",
      url: "/api/invites/accept",
      payload: { token, email: "friend@example.com", displayName: "Friend", password: pw },
    });
    expect(accept.statusCode).toBe(200);
    expect(accept.json().user.role).toBe("athlete");
    const friend = cookieOf(accept);
    const notOwner = await app.inject({ method: "POST", url: "/api/invites", headers: { cookie: friend }, payload: {} });
    expect(notOwner.statusCode).toBe(403);
    const reuse = await app.inject({
      method: "POST",
      url: "/api/invites/accept",
      payload: { token, email: "other@example.com", displayName: "Other", password: pw },
    });
    expect(reuse.statusCode).toBe(400);
  });
});
