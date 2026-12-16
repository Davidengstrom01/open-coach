import { eq, inArray, sql } from "drizzle-orm";
import { appConfig, foods, type Db } from "@open-coach/db";

/**
 * Downloads Livsmedelsverket's food composition database (about 2,600 foods)
 * into the foods table, so lookups are instant, work offline and never send
 * what the user eats anywhere. Only foods whose version changed are fetched
 * again on later refreshes.
 */

export const LMV_URL = process.env.LIVSMEDELSVERKET_URL ?? "https://dataportal.livsmedelsverket.se/livsmedel/api/v1";
const HEADERS = { "user-agent": "open-coach/0.1 (self-hosted food lookup)", accept: "application/json" };
const REFRESH_MS = 30 * 24 * 3600 * 1000;
const RETRY_MS = 6 * 3600 * 1000;
const SYNCED_KEY = "foods_synced_at";

type Fetch = typeof fetch;

interface ListItem { nummer: number; namn: string; version: string }
interface Nutrient { euroFIRkod: string; enhet: string; varde: number | null }

async function getJson<T>(f: Fetch, url: string): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await f(url, { headers: HEADERS, signal: AbortSignal.timeout(20_000) });
      if (res.ok) return (await res.json()) as T;
      last = new Error(`HTTP ${res.status} for ${url}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
  }
  throw last;
}

async function listAll(f: Fetch, base: string, lang: 1 | 2): Promise<ListItem[]> {
  const out: ListItem[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await getJson<{ livsmedel: ListItem[] }>(f, `${base}/livsmedel?offset=${offset}&limit=1000&sprak=${lang}`);
    out.push(...page.livsmedel);
    if (page.livsmedel.length < 1000) return out;
  }
}

/** Per-100 g values from a food's nutrient list. */
export function pickNutrients(list: Nutrient[]) {
  const get = (code: string, unit?: string) => {
    const n = list.find((x) => x.euroFIRkod === code && (!unit || x.enhet === unit));
    return n?.varde ?? null;
  };
  return {
    kcal: get("ENERC", "kcal"),
    proteinG: get("PROT"),
    carbsG: get("CHO"),
    fatG: get("FAT"),
    fiberG: get("FIBT"),
    sugarG: get("SUGAR"),
    saltG: get("NACL"),
    alcoholG: get("ALC"),
  };
}

export async function syncFoods(db: Db, opts: { fetch?: Fetch; base?: string; concurrency?: number } = {}) {
  const f = opts.fetch ?? fetch;
  const base = opts.base ?? LMV_URL;
  const [sv, en] = await Promise.all([listAll(f, base, 1), listAll(f, base, 2).catch(() => [] as ListItem[])]);
  const english = new Map(en.map((x) => [x.nummer, x.namn]));

  const have = new Map((await db.select({ id: foods.id, version: foods.version, nameEn: foods.nameEn }).from(foods)).map((r) => [r.id, r]));
  const changed = sv.filter((x) => have.get(x.nummer)?.version !== x.version);

  // Names can change without a new version only in English; keep them current cheaply.
  for (const x of sv) {
    const h = have.get(x.nummer);
    const nameEn = english.get(x.nummer) ?? null;
    if (h && h.version === x.version && nameEn && h.nameEn !== nameEn) {
      await db.update(foods).set({ nameEn, search: searchText(x.namn, nameEn) }).where(eq(foods.id, x.nummer));
    }
  }

  let next = 0;
  let failed = 0;
  const worker = async () => {
    while (next < changed.length) {
      const x = changed[next++]!;
      try {
        const values = pickNutrients(await getJson<Nutrient[]>(f, `${base}/livsmedel/${x.nummer}/naringsvarden?sprak=1`));
        const nameEn = english.get(x.nummer) ?? null;
        const row = { id: x.nummer, nameSv: x.namn, nameEn, search: searchText(x.namn, nameEn), version: x.version, ...values };
        await db.insert(foods).values(row).onConflictDoUpdate({ target: foods.id, set: { ...row, updatedAt: new Date() } });
      } catch {
        failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 4 }, worker));

  // Foods Livsmedelsverket removed.
  const live = new Set(sv.map((x) => x.nummer));
  const gone = [...have.keys()].filter((id) => !live.has(id));
  if (gone.length) await db.delete(foods).where(inArray(foods.id, gone));

  const total = (await db.select({ n: sql<number>`count(*)::int` }).from(foods))[0]!.n;
  if (failed === 0) await markSynced(db);
  return { total, fetched: changed.length - failed, failed, removed: gone.length };
}

export function searchText(sv: string, en: string | null) {
  return `${sv} | ${en ?? ""}`.toLowerCase();
}

async function markSynced(db: Db) {
  const value = new Date().toISOString();
  await db.insert(appConfig).values({ key: SYNCED_KEY, value }).onConflictDoUpdate({ target: appConfig.key, set: { value } });
}

export async function foodsSyncedAt(db: Db): Promise<Date | null> {
  const [r] = await db.select().from(appConfig).where(eq(appConfig.key, SYNCED_KEY));
  return r ? new Date(r.value) : null;
}

let lastTry = 0;

/** Scheduler job: download the database on first start, then refresh monthly. */
export async function runFoodSync(db: Db, log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void }, now = Date.now()) {
  if (process.env.FOOD_LOOKUP === "off") return;
  const synced = await foodsSyncedAt(db);
  if (synced && now - synced.getTime() < REFRESH_MS) return;
  if (now - lastTry < RETRY_MS && lastTry > 0) return;
  lastTry = now;
  try {
    const r = await syncFoods(db);
    log.info(r, "food database synced from Livsmedelsverket");
  } catch (err) {
    log.warn({ err: (err as Error).message }, "food database sync failed; will retry");
  }
}
