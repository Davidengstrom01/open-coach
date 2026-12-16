import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, events, plannedSessions, runMigrations, seasonPhases, seasons, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { buildIcs, escapeText, fold } from "../src/calendar/ics.js";
import { addDays, localDate } from "../src/coach/time.js";
import { Encryptor } from "../src/lib/crypto.js";

describe("iCalendar format", () => {
  it("escapes text and folds long lines without splitting characters", () => {
    expect(escapeText("a,b;c\\d\ne")).toBe("a\\,b\;c\\\\d\\ne");
    const long = `SUMMARY:${"Ö".repeat(60)}`;
    const folded = fold(long);
    for (const l of folded.split("\r\n")) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
    expect(folded.replaceAll("\r\n ", "")).toBe(long);
  });
  it("writes all-day items with an exclusive end date", () => {
    const ics = buildIcs({ name: "T", tz: "Europe/Stockholm", items: [{ uid: "x@y", date: "2026-12-31", summary: "Swim", updatedAt: new Date("2026-12-16T10:00:00Z") }] });
    expect(ics).toContain("DTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101\r\n");
    expect(ics).toContain("DTSTAMP:20261216T100000Z");
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("calendar feed (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = "";

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    app = await buildApp({ db, enc: new Encryptor(Buffer.alloc(32, 7).toString("base64")), cookieSecure: false, logger: false });
    const t = await createPairingToken(db, "setup");
    const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token: t.token, displayName: "Me" } });
    cookie = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
    const [u] = await db.select().from(users);
    const today = localDate(u!.timezone);
    await db.insert(plannedSessions).values([
      { userId: u!.id, date: today, sport: "swimming", title: "Threshold swim", purpose: "Speed", details: { description: "10 × 100 m, 15 s rest" } },
      { userId: u!.id, date: addDays(today, 1), sport: "rest", title: "Rest" },
      { userId: u!.id, date: addDays(today, 2), sport: "running", title: "Intervals", status: "skipped" },
      { userId: u!.id, date: addDays(today, 3), sport: "strength", title: "Legs", status: "done" },
    ]);
    const [s] = await db.insert(seasons).values({ userId: u!.id, name: "S", startsOn: addDays(today, -10), endsOn: addDays(today, 200) }).returning();
    await db.insert(seasonPhases).values({ userId: u!.id, seasonId: s!.id, name: "Base", kind: "base", startsOn: addDays(today, -10), endsOn: addDays(today, 60), focus: "Volume" });
    await db.insert(events).values({ userId: u!.id, name: "Ö till ö", date: addDays(today, 200), priority: "A", format: "75 km", location: "Sandhamn, Stockholm" });
  });
  afterAll(async () => {
    await app?.close();
    await db?.pool.end();
  });

  it("is off until turned on, and only for the signed-in phone", async () => {
    expect((await app.inject({ url: "/api/calendar" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/calendar", headers: { cookie } })).json()).toEqual({ enabled: false, path: null });
    expect((await app.inject({ url: "/api/calendar/feed/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.ics" })).statusCode).toBe(404);
  });

  it("serves the plan, events and phases at a secret link", async () => {
    const on = (await app.inject({ method: "POST", url: "/api/calendar", headers: { cookie }, payload: { action: "enable" } })).json();
    expect(on.path).toMatch(/^\/api\/calendar\/feed\/[A-Za-z0-9_-]{32}\.ics$/);
    // Turning it on again keeps the same link.
    expect((await app.inject({ method: "POST", url: "/api/calendar", headers: { cookie }, payload: { action: "enable" } })).json().path).toBe(on.path);

    const res = await app.inject({ url: on.path }); // no cookie: the calendar app fetches it
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/calendar");
    const ics = res.body;
    expect(ics).toContain("SUMMARY:Threshold swim");
    expect(ics).toContain("DESCRIPTION:Speed\\n\\n10 × 100 m\\, 15 s rest");
    expect(ics).not.toContain("SUMMARY:Rest");
    expect(ics).toMatch(/SUMMARY:Intervals\r\n(?:.*\r\n)*?STATUS:CANCELLED/);
    expect(ics).toContain("SUMMARY:✓ Legs");
    expect(ics).toContain("SUMMARY:Ö till ö (A)");
    expect(ics).toContain("LOCATION:Sandhamn\\, Stockholm");
    expect(ics).toContain("SUMMARY:Phase: Base");
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(5);

    // A new link retires the old one; turning it off retires both.
    const reset = (await app.inject({ method: "POST", url: "/api/calendar", headers: { cookie }, payload: { action: "reset" } })).json();
    expect(reset.path).not.toBe(on.path);
    expect((await app.inject({ url: on.path })).statusCode).toBe(404);
    expect((await app.inject({ url: reset.path })).statusCode).toBe(200);
    await app.inject({ method: "POST", url: "/api/calendar", headers: { cookie }, payload: { action: "disable" } });
    expect((await app.inject({ url: reset.path })).statusCode).toBe(404);
  });
});
