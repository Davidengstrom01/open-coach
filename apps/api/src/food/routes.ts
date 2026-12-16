import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { foods, type Db } from "@open-coach/db";
import { foodsSyncedAt } from "./livsmedelsverket.js";
import { searchFoods } from "./search.js";

export async function foodRoutes(app: FastifyInstance, opts: { db: Db }) {
  const { db } = opts;

  app.get<{ Querystring: { q?: string } }>("/api/foods", async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: "not_signed_in" });
    const q = (req.query.q ?? "").slice(0, 80);
    const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(foods);
    const synced = await foodsSyncedAt(db);
    return { available: count!.n > 0, count: count!.n, syncedAt: synced?.toISOString() ?? null, matches: q.trim() ? await searchFoods(db, q, 8) : [] };
  });
}
