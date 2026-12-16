import { sql } from "drizzle-orm";
import { foods, type Db } from "@open-coach/db";

export interface FoodMatch {
  id: number;
  name: string;
  name_en: string | null;
  per_100g: Per100;
}
interface Per100 { kcal: number | null; protein_g: number | null; carbs_g: number | null; fat_g: number | null; fiber_g: number | null; sugar_g: number | null; salt_g: number | null }

/**
 * Fuzzy search in Swedish and English names. Every word of the query should
 * appear (as a word or part of one, so "kyckling" finds "Kycklingfilé");
 * trigram similarity ranks the rest and catches spelling slips.
 */
/** Everyday words Livsmedelsverket names differently. */
const SYNONYMS: Record<string, string> = {
  "knäckebröd": "hårt bröd",
  "kycklingfilé": "kyckling bröstfilé",
  "kycklingbröst": "kyckling bröstfilé",
  "kycklingfile": "kyckling bröstfilé",
};

const contains = (w: string) => sql`${foods.search} like ${"%" + w + "%"}`;

async function hits(db: Db, words: string[]) {
  const r = await db.select({ n: sql<number>`count(*)::int` }).from(foods).where(sql.join(words.map(contains), sql` and `));
  return r[0]!.n;
}

/** A word with no hits may be a compound ("kycklinglever"): try splitting it in two. */
async function splitCompound(db: Db, w: string): Promise<string[]> {
  if (w.length < 7 || (await hits(db, [w])) > 0) return [w];
  let best: { parts: string[]; n: number } | null = null;
  for (let i = 3; i <= w.length - 3; i++) {
    const parts = [w.slice(0, i), w.slice(i)];
    const n = await hits(db, parts);
    if (n > 0 && (!best || n < best.n)) best = { parts, n };
  }
  return best?.parts ?? [w];
}

/**
 * Fuzzy search in Swedish and English names. Livsmedelsverket puts the
 * category first ("Gris skinka rökt", "Ost hårdost fett 28%"), so matches in
 * the part before " m. " ("with") rank above dishes that merely contain the
 * food ("Lasagne m. skinka"). Trigram similarity ranks the rest and catches
 * spelling slips.
 */
export async function searchFoods(db: Db, query: string, limit = 5): Promise<FoodMatch[]> {
  let q = query.toLowerCase().normalize("NFC").replace(/[^\p{L}\p{N},. ]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!q) return [];
  q = SYNONYMS[q] ?? q;
  const words: string[] = [];
  for (const w of q.split(" ").filter((w) => w.length > 1).slice(0, 6)) words.push(...(await splitCompound(db, w)));
  if (!words.length) return [];

  const head = sql`split_part(${foods.search}, ' m. ', 1)`;
  const allWords = sql.join(words.map(contains), sql` and `);
  const allInHead = sql.join(words.map((w) => sql`${head} like ${"%" + w + "%"}`), sql` and `);
  const score = sql<number>`(case when ${allWords} then 1 else 0 end)
    + (case when ${allInHead} then 0.5 else 0 end)
    + (case when ${foods.search} like ${words[0] + "%"} then 0.3 else 0 end)
    + word_similarity(${q}, ${foods.search})
    - length(${foods.nameSv}) / 400.0`;
  const rows = await db
    .select({
      id: foods.id,
      nameSv: foods.nameSv,
      nameEn: foods.nameEn,
      kcal: foods.kcal,
      proteinG: foods.proteinG,
      carbsG: foods.carbsG,
      fatG: foods.fatG,
      fiberG: foods.fiberG,
      sugarG: foods.sugarG,
      saltG: foods.saltG,
    })
    .from(foods)
    .where(sql`(${allWords}) or ${q} <% ${foods.search}`)
    .orderBy(sql`${score} desc`, foods.id)
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    name: r.nameSv,
    name_en: r.nameEn,
    per_100g: { kcal: r.kcal, protein_g: r.proteinG, carbs_g: r.carbsG, fat_g: r.fatG, fiber_g: r.fiberG, sugar_g: r.sugarG, salt_g: r.saltG },
  }));
}

/** Values for a portion, rounded for display. */
export function forPortion(p: Per100, grams: number) {
  const k = grams / 100;
  const r1 = (v: number | null) => (v == null ? null : Math.round(v * k * 10) / 10);
  return { grams, kcal: p.kcal == null ? null : Math.round(p.kcal * k), protein_g: r1(p.protein_g), carbs_g: r1(p.carbs_g), fat_g: r1(p.fat_g), fiber_g: r1(p.fiber_g) };
}

export async function hasFoods(db: Db) {
  const r = await db.execute(sql`select exists(select 1 from foods) as ok`);
  return Boolean((r.rows[0] as { ok: boolean }).ok);
}
