import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, foods, meals, runMigrations, users, type Db } from "@open-coach/db";
import { buildApp } from "../src/app.js";
import { createPairingToken } from "../src/auth/pairing.js";
import { runTool, type ToolContext } from "../src/coach/tools.js";
import { pickNutrients, syncFoods } from "../src/food/livsmedelsverket.js";
import { forPortion, searchFoods } from "../src/food/search.js";
import { Encryptor } from "../src/lib/crypto.js";

const n = (code: string, varde: number, enhet = "g") => ({ euroFIRkod: code, enhet, varde });

describe("food values", () => {
  it("picks per-100 g nutrients, kcal not kJ", () => {
    const v = pickNutrients([n("ENERC", 3700, "kJ"), n("ENERC", 165, "kcal"), n("PROT", 31), n("FAT", 3.6), n("CHO", 0)]);
    expect(v).toMatchObject({ kcal: 165, proteinG: 31, fatG: 3.6, carbsG: 0, fiberG: null });
  });
  it("scales to a portion", () => {
    expect(forPortion({ kcal: 104, protein_g: 23.1, carbs_g: 0, fat_g: 1.2, fiber_g: null, sugar_g: null, salt_g: null }, 150)).toEqual({
      grams: 150, kcal: 156, protein_g: 34.7, carbs_g: 0, fat_g: 1.8, fiber_g: null,
    });
  });
});

const url = process.env.TEST_DATABASE_URL;

/** A stand-in for Livsmedelsverket's API. */
function fakeLmv(list: { nummer: number; namn: string; en: string; version: string; kcal: number; prot: number }[]) {
  const calls: string[] = [];
  const f = (async (input: string | URL) => {
    const u = new URL(String(input));
    calls.push(u.pathname);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (u.pathname.endsWith("/livsmedel")) {
      const en = u.searchParams.get("sprak") === "2";
      return json({ livsmedel: list.map((x) => ({ nummer: x.nummer, namn: en ? x.en : x.namn, version: x.version })) });
    }
    const id = Number(u.pathname.split("/").at(-2));
    const x = list.find((y) => y.nummer === id)!;
    return json([n("ENERC", x.kcal, "kcal"), n("ENERC", x.kcal * 4.18, "kJ"), n("PROT", x.prot), n("FAT", 1), n("CHO", 2)]);
  }) as typeof fetch;
  return { f, calls };
}

const LIST = [
  { nummer: 1, namn: "Mjölk fett 3% berikad", en: "Milk 3% fat fortified", version: "v1", kcal: 60, prot: 3.5 },
  { nummer: 2, namn: "Brunsås m. mjölk", en: "Brown sauce w/ milk", version: "v1", kcal: 139, prot: 3 },
  { nummer: 3, namn: "Kyckling bröstfilé rå u. skinn", en: "Chicken breast raw no skin", version: "v1", kcal: 104, prot: 23 },
  { nummer: 4, namn: "Ris jasmin kokt", en: "Rice jasmine boiled", version: "v1", kcal: 130, prot: 2.7 },
  { nummer: 5, namn: "Hårt bröd fullkorn råg", en: "Crisp bread wholegrain rye", version: "v1", kcal: 340, prot: 9 },
];

describe.skipIf(!url)("food database (needs TEST_DATABASE_URL)", () => {
  let db: Db;
  let ctx: ToolContext;

  beforeAll(async () => {
    if (!/test/i.test(new URL(url!).pathname)) throw new Error("TEST_DATABASE_URL must name a *test* database");
    db = createDb(url);
    await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await runMigrations(db);
    const [u] = await db.insert(users).values({ displayName: "Me" }).returning();
    ctx = { db, userId: u!.id, tz: "Europe/Stockholm", today: "2026-12-16" };
  });
  afterAll(async () => db?.pool.end());

  it("tells the coach to estimate before the database is downloaded", async () => {
    const out = await runTool(ctx, "lookup_food", { items: [{ query: "mjölk" }] });
    expect(out.result).toMatchObject({ available: false });
  });

  it("downloads everything, then only what changed", async () => {
    const a = fakeLmv(LIST);
    expect(await syncFoods(db, { fetch: a.f, base: "http://lmv.test/api/v1" })).toEqual({ total: 5, fetched: 5, failed: 0, removed: 0 });
    const [row] = await db.select().from(foods).where(sql`id = 3`);
    expect(row).toMatchObject({ nameSv: "Kyckling bröstfilé rå u. skinn", nameEn: "Chicken breast raw no skin", kcal: 104, proteinG: 23 });

    const next = LIST.filter((x) => x.nummer !== 5).map((x) => (x.nummer === 1 ? { ...x, version: "v2", kcal: 61 } : x));
    const b = fakeLmv(next);
    expect(await syncFoods(db, { fetch: b.f, base: "http://lmv.test/api/v1" })).toEqual({ total: 4, fetched: 1, failed: 0, removed: 1 });
    expect(b.calls.filter((c) => c.endsWith("/naringsvarden"))).toEqual(["/api/v1/livsmedel/1/naringsvarden"]);
    await syncFoods(db, { fetch: fakeLmv(LIST).f, base: "http://lmv.test/api/v1" });
  });

  it("ranks the food itself above dishes that contain it", async () => {
    expect((await searchFoods(db, "mjölk"))[0]!.name).toBe("Mjölk fett 3% berikad");
    expect((await searchFoods(db, "Kycklingfilé"))[0]!.name).toBe("Kyckling bröstfilé rå u. skinn"); // synonym
    expect((await searchFoods(db, "chicken breast"))[0]!.id).toBe(3); // English
    expect((await searchFoods(db, "knäckebröd"))[0]!.name).toBe("Hårt bröd fullkorn råg");
    expect((await searchFoods(db, "jasminris"))[0]!.id).toBe(4); // compound split
    expect(await searchFoods(db, "%")).toEqual([]);
  });

  it("looks up a whole meal and logs it with its source", async () => {
    const out = await runTool(ctx, "lookup_food", { items: [{ query: "kyckling bröstfilé", grams: 150 }, { query: "ris kokt", grams: 200 }, { query: "xyzzy" }] });
    const r = out.result as { items: { matches: { portion: { kcal: number } }[]; note?: string }[]; total_of_first_matches: { kcal: number; protein_g: number; items_found: number } };
    expect(r.items[0]!.matches[0]!.portion.kcal).toBe(156);
    expect(r.items[2]!.note).toMatch(/estimate/);
    expect(r.total_of_first_matches).toMatchObject({ kcal: 156 + 260, protein_g: 39.9, items_found: 2 });
    expect(out.receipt).toBeUndefined();

    const logged = await runTool(ctx, "log_meal", { description: "kyckling och ris", name: "lunch", kcal: 416, protein_g: 39.9, nutrition_source: "livsmedelsverket" });
    expect(logged.receipt).toBe("Logged lunch · 416 kcal · 40 g protein · Livsmedelsverket");
    expect((await db.select().from(meals))[0]!.nutritionSource).toBe("livsmedelsverket");
  });

  it("serves search to the signed-in phone only", async () => {
    const app = await buildApp({ db, enc: new Encryptor(Buffer.alloc(32, 5).toString("base64")), cookieSecure: false, logger: false });
    expect((await app.inject({ url: "/api/foods?q=mjölk" })).statusCode).toBe(401);
    const t = await createPairingToken(db, "setup");
    const res = await app.inject({ method: "POST", url: "/api/pair/claim", payload: { token: t.token, displayName: "Me" } });
    const cookie = `oc_session=${res.cookies.find((c) => c.name === "oc_session")!.value}`;
    const body = (await app.inject({ url: `/api/foods?q=${encodeURIComponent("mjölk")}`, headers: { cookie } })).json();
    expect(body).toMatchObject({ available: true, count: 5 });
    expect(body.matches[0].name).toBe("Mjölk fett 3% berikad");
    await app.close();
  });
});
